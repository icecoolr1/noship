using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace NoShip
{
    /// <summary>界面语言：与 macOS 壳一致，默认跟随系统 (zh* -> 中文，其余 -> 英文)，网页端切换后经 WebView2 消息同步过来。</summary>
    internal static class Lang
    {
        private static string current = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh" ? "zh-CN" : "en";

        public static string Current
        {
            get { return current; }
            set { current = value == "en" ? "en" : "zh-CN"; }
        }

        public static string T(string zh, string en)
        {
            return current == "en" ? en : zh;
        }
    }

    internal static class NativeMethods
    {
        [DllImport("user32.dll")]
        internal static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool CloseHandle(IntPtr hObject);
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct JobBasicLimitInformation
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct JobIoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct JobExtendedLimitInformation
    {
        public JobBasicLimitInformation BasicLimitInformation;
        public JobIoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    internal static class Program
    {
        private const string InstanceMutexName = @"Local\NoShipDesktopShell";
        private const string ShowEventName = @"Local\NoShipDesktopShow";

        [STAThread]
        private static void Main()
        {
            bool createdNew;
            using (var mutex = new Mutex(true, InstanceMutexName, out createdNew))
            {
                if (!createdNew)
                {
                    // 已有实例在运行：通知它把主窗口唤到前台，然后自己退出（对应 macOS 点击 Dock 图标的重新打开）
                    try
                    {
                        using (var existing = EventWaitHandle.OpenExisting(ShowEventName))
                        {
                            existing.Set();
                        }
                    }
                    catch
                    {
                        /* 已有实例尚未创建事件或正在退出 */
                    }
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (var showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ShowEventName))
                {
                    Application.Run(new MainForm(showEvent));
                }
            }
        }
    }

    internal sealed class MainForm : Form
    {
        private const int InitialWidth = 1240;
        private const int InitialHeight = 820;
        private const int MinimumWidth = 880;
        private const int MinimumHeight = 600;

        private readonly string baseUrl;
        private readonly string appUrl;
        private readonly WebView2 webView;
        private readonly EventWaitHandle showEvent;
        private NotifyIcon tray;
        private Process backend;
        private IntPtr jobHandle = IntPtr.Zero;
        private volatile bool quitting;

        public MainForm(EventWaitHandle showEvent)
        {
            this.showEvent = showEvent;

            string addr = Environment.GetEnvironmentVariable("NOSHIP_ADDR");
            if (string.IsNullOrWhiteSpace(addr)) addr = "127.0.0.1:17788";
            addr = addr.Trim();
            if (addr.StartsWith("0.0.0.0:", StringComparison.Ordinal))
            {
                addr = "127.0.0.1:" + addr.Substring("0.0.0.0:".Length);
            }
            baseUrl = "http://" + addr.TrimEnd('/') + "/";
            appUrl = baseUrl;

            Text = "No-Ship";
            StartPosition = FormStartPosition.CenterScreen;
            Size = new Size(InitialWidth, InitialHeight);
            MinimumSize = new Size(MinimumWidth, MinimumHeight);

            try
            {
                Icon = LoadAppIcon(SystemInformation.IconSize);
            }
            catch
            {
                try { Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            }

            webView = new WebView2();
            webView.Dock = DockStyle.Fill;
            Controls.Add(webView);
        }

        private static Icon LoadAppIcon(Size size)
        {
            var assembly = typeof(MainForm).Assembly;
            using (var stream = assembly.GetManifestResourceStream("NoShip.app.ico"))
            {
                if (stream != null)
                {
                    return new Icon(stream, size);
                }
            }
            return System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            StartShowListener();
            if (!StartBackend())
            {
                quitting = true;
                BeginInvoke((Action)Close);
                return;
            }
            SetupTray();
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            if (quitting) return;
            if (!await InitWebViewAsync()) return;
            await WaitForBackendAsync();
            if (quitting) return;
            var core = webView.CoreWebView2;
            if (core != null) core.Navigate(appUrl);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!quitting && e.CloseReason == CloseReason.UserClosing)
            {
                // 和 macOS 壳一致：点关闭只隐藏到系统托盘，后台核心与隐匿隧道继续运行
                e.Cancel = true;
                Hide();
                return;
            }
            base.OnFormClosing(e);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            quitting = true;
            if (showEvent != null)
            {
                try { showEvent.Set(); } catch { }
            }
            if (tray != null)
            {
                try
                {
                    tray.Visible = false;
                    tray.Dispose();
                }
                catch
                {
                }
                tray = null;
            }
            StopBackend();
            base.OnFormClosed(e);
        }

        // ------------------------------------------------------------------ 后台核心进程

        private bool StartBackend()
        {
            string dir = AppDomain.CurrentDomain.BaseDirectory;
            string corePath = Path.Combine(dir, "NoShipCore.exe");
            if (!File.Exists(corePath))
            {
                MessageBox.Show(this,
                    Lang.T("找不到内置核心程序 NoShipCore.exe，请重新解压完整的 No-Ship 压缩包。",
                        "The bundled core NoShipCore.exe was not found. Please extract the full No-Ship archive again."),
                    "No-Ship", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }

            string dataDir = Environment.GetEnvironmentVariable("NOSHIP_DATA_DIR");
            if (string.IsNullOrWhiteSpace(dataDir))
            {
                dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "No-Ship");
            }

            var psi = new ProcessStartInfo
            {
                FileName = corePath,
                Arguments = "--serve",
                WorkingDirectory = dir,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            psi.EnvironmentVariables["NOSHIP_DATA_DIR"] = dataDir;

            try
            {
                backend = Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this,
                    Lang.T("启动本地核心失败：" + ex.Message, "Failed to start the local core: " + ex.Message),
                    "No-Ship", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }
            if (backend == null) return false;
            AttachToJob(backend);
            return true;
        }

        /// <summary>
        /// 把核心进程放进一个 KILL_ON_JOB_CLOSE 的 Job 对象：壳进程无论正常退出还是被结束，核心都不会成为孤儿进程。
        /// 失败时忽略（退回正常退出时 Kill 的行为）。
        /// </summary>
        private void AttachToJob(Process process)
        {
            try
            {
                jobHandle = NativeMethods.CreateJobObject(IntPtr.Zero, null);
                if (jobHandle == IntPtr.Zero) return;
                var info = new JobExtendedLimitInformation();
                info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                int length = Marshal.SizeOf(typeof(JobExtendedLimitInformation));
                IntPtr buffer = Marshal.AllocHGlobal(length);
                try
                {
                    Marshal.StructureToPtr(info, buffer, false);
                    if (!NativeMethods.SetInformationJobObject(jobHandle, 9, buffer, (uint)length) ||
                        !NativeMethods.AssignProcessToJobObject(jobHandle, process.Handle))
                    {
                        NativeMethods.CloseHandle(jobHandle);
                        jobHandle = IntPtr.Zero;
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
            }
            catch
            {
                if (jobHandle != IntPtr.Zero)
                {
                    try { NativeMethods.CloseHandle(jobHandle); } catch { }
                    jobHandle = IntPtr.Zero;
                }
            }
        }

        private void StopBackend()
        {
            try
            {
                if (backend != null)
                {
                    if (!backend.HasExited)
                    {
                        backend.Kill();
                        backend.WaitForExit(2000);
                    }
                    backend.Dispose();
                    backend = null;
                }
            }
            catch
            {
            }
            if (jobHandle != IntPtr.Zero)
            {
                try { NativeMethods.CloseHandle(jobHandle); } catch { }
                jobHandle = IntPtr.Zero;
            }
        }

        // ------------------------------------------------------------------ 托盘与窗口

        private void SetupTray()
        {
            tray = new NotifyIcon();
            try
            {
                tray.Icon = LoadAppIcon(SystemInformation.SmallIconSize);
            }
            catch
            {
                tray.Icon = SystemIcons.Application;
            }
            tray.Text = "No-Ship";
            tray.Visible = true;
            tray.MouseClick += OnTrayMouseClick;
            RebuildTrayMenu();
        }

        private void OnTrayMouseClick(object sender, MouseEventArgs e)
        {
            // 双击会先触发一次 Clicks == 1 的单击事件；只认第一次单击，避免双击时切换两次
            if (e.Button == MouseButtons.Left && e.Clicks == 1)
            {
                ToggleMainWindow();
            }
        }

        private void RebuildTrayMenu()
        {
            if (tray == null) return;
            var menu = new ContextMenuStrip();
            menu.Items.Add(Lang.T("显示 / 隐藏主窗口", "Show / Hide Main Window"), null, delegate { ToggleMainWindow(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(Lang.T("刷新节点任务列表", "Reload Node List"), null, delegate { ReloadWebView(); });
            menu.Items.Add(Lang.T("全局紧急自沉 (销毁全部节点与密钥)", "Emergency Scuttle All (destroy all nodes and keys)"), null, delegate { TriggerPanicScuttle(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(Lang.T("退出 No-Ship", "Quit No-Ship"), null, delegate { QuitApp(); });
            var old = tray.ContextMenuStrip;
            tray.ContextMenuStrip = menu;
            if (old != null) old.Dispose();
        }

        private void StartShowListener()
        {
            if (showEvent == null) return;
            var thread = new Thread(delegate ()
            {
                while (true)
                {
                    bool signaled;
                    try { signaled = showEvent.WaitOne(); }
                    catch { break; }
                    if (!signaled || quitting) break;
                    try
                    {
                        if (IsHandleCreated && !IsDisposed)
                        {
                            BeginInvoke((Action)ShowMainWindow);
                        }
                    }
                    catch
                    {
                        break;
                    }
                }
            });
            thread.IsBackground = true;
            thread.Name = "NoShipShowListener";
            thread.Start();
        }

        private void ShowMainWindow()
        {
            if (InvokeRequired)
            {
                try { BeginInvoke((Action)ShowMainWindow); } catch { }
                return;
            }
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            NativeMethods.SetForegroundWindow(Handle);
        }

        private void ToggleMainWindow()
        {
            if (Visible && ActiveForm == this)
            {
                Hide();
            }
            else
            {
                ShowMainWindow();
            }
        }

        private void QuitApp()
        {
            quitting = true;
            Close();
        }

        // ------------------------------------------------------------------ WebView2

        private async Task<bool> InitWebViewAsync()
        {
            string userDataFolder = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "No-Ship", "WebView2");
            try
            {
                var environment = await CoreWebView2Environment.CreateAsync(null, userDataFolder);
                await webView.EnsureCoreWebView2Async(environment);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this,
                    Lang.T(
                        "无法启动内置浏览器组件 WebView2：" + ex.Message + "\n\nWindows 11 与大多数 Windows 10 已自带 Microsoft Edge WebView2 Runtime；如缺失请安装后重试。",
                        "Failed to start the built-in WebView2 component: " + ex.Message + "\n\nWindows 11 and most Windows 10 installations already include Microsoft Edge WebView2 Runtime; install it and try again if it is missing."),
                    "No-Ship", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }
            var core = webView.CoreWebView2;
            if (core == null) return false;
            core.Settings.IsStatusBarEnabled = false;
            core.WebMessageReceived += OnWebMessageReceived;
            core.NavigationCompleted += OnNavigationCompleted;
            return true;
        }

        private async Task WaitForBackendAsync()
        {
            string statusUrl = baseUrl + "api/v1/status";
            try
            {
                using (var http = new HttpClient { Timeout = TimeSpan.FromSeconds(1) })
                {
                    for (int i = 0; i < 80 && !quitting; i++)
                    {
                        try
                        {
                            using (var response = await http.GetAsync(statusUrl))
                            {
                                if (response.IsSuccessStatusCode) return;
                            }
                        }
                        catch
                        {
                        }
                        await Task.Delay(250);
                    }
                }
            }
            catch
            {
            }
        }

        private async void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (e.IsSuccess || quitting) return;
            // 本地核心可能还没就绪或刚重启：稍等后重试加载，而不是把错误页留在窗口里
            await Task.Delay(1000);
            if (quitting) return;
            await WaitForBackendAsync();
            if (quitting) return;
            var core = webView.CoreWebView2;
            if (core != null) core.Navigate(appUrl);
        }

        // 网页端 (src/renderer/i18n.ts) 切换界面语言后经 window.chrome.webview 发来 {type:"language", lang:"zh-CN"|"en"}，据此重建托盘菜单
        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string json;
            try
            {
                json = e.WebMessageAsJson;
            }
            catch
            {
                return;
            }
            if (string.IsNullOrEmpty(json)) return;
            if (!Regex.IsMatch(json, "\"type\"\\s*:\\s*\"language\"")) return;
            var match = Regex.Match(json, "\"lang\"\\s*:\\s*\"([^\"]+)\"");
            if (!match.Success) return;
            string next = match.Groups[1].Value == "en" ? "en" : "zh-CN";
            if (next == Lang.Current) return;
            Lang.Current = next;
            RebuildTrayMenu();
        }

        private void ReloadWebView()
        {
            if (quitting) return;
            var core = webView.CoreWebView2;
            if (core == null) return;
            if (core.Source == null || core.Source == "about:blank")
            {
                core.Navigate(appUrl);
            }
            else
            {
                core.Reload();
            }
        }

        private void TriggerPanicScuttle()
        {
            string url = baseUrl + "api/v1/nodes/scuttle-all";
            Task.Run(async delegate
            {
                try
                {
                    using (var http = new HttpClient { Timeout = TimeSpan.FromSeconds(30) })
                    using (var response = await http.PostAsync(url, null))
                    {
                    }
                }
                catch
                {
                    /* 与 macOS 壳一致：核心离线时忽略失败 */
                }
                try
                {
                    if (IsHandleCreated && !IsDisposed)
                    {
                        BeginInvoke((Action)ReloadWebView);
                    }
                }
                catch
                {
                }
            });
        }
    }
}
