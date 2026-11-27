using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Baq tester")]
[assembly: System.Reflection.AssemblyCompany("Baqdesign.Team")]
[assembly: System.Reflection.AssemblyProduct("Baq tester")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]

internal static class Program {
    [STAThread]
    private static void Main(string[] args) {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        string name = @"Local\BaqTester-" + WindowsIdentity.GetCurrent().User.Value;
        using (var open = new EventWaitHandle(false, EventResetMode.AutoReset, name + "-open"))
        using (var quit = new EventWaitHandle(false, EventResetMode.AutoReset, name + "-quit")) {
            if (Array.IndexOf(args, "--quit") >= 0) { quit.Set(); return; }
            bool first;
            using (var mutex = new Mutex(true, name, out first)) {
                if (!first) { open.Set(); return; }
                try {
                    Application.Run(new TesterContext(open, quit, Array.IndexOf(args, "--no-browser") < 0));
                } catch (Exception error) {
                    MessageBox.Show(error.Message, "Baq tester", MessageBoxButtons.OK, MessageBoxIcon.Error);
                } finally { mutex.ReleaseMutex(); }
            }
        }
    }
}

internal sealed class TesterContext : ApplicationContext {
    private readonly NotifyIcon tray;
    private readonly System.Windows.Forms.Timer timer;
    private readonly EventWaitHandle openEvent, quitEvent;
    private readonly Process server;
    private readonly Job job;
    private readonly string url, instance, userDir;
    private readonly bool openOnReady;
    private readonly DateTime start = DateTime.UtcNow;
    private readonly ToolStripMenuItem openItem;
    private bool ready, closing;
    private Task<bool> probe;
    private readonly object logLock = new object();

    internal TesterContext(EventWaitHandle open, EventWaitHandle quit, bool openBrowser) {
        openEvent = open; quitEvent = quit; openOnReady = openBrowser;
        string folder = AppDomain.CurrentDomain.BaseDirectory;
        string node = Path.Combine(folder, "runtime", "node.exe");
        if (!File.Exists(node)) throw new FileNotFoundException("Не найден runtime\\node.exe. Распакуйте ZIP целиком или переустановите Baq tester.");
        userDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Baq tester");
        Directory.CreateDirectory(userDir);
        int port = FindPort();
        url = "http://127.0.0.1:" + port;
        instance = Guid.NewGuid().ToString("N");
        job = new Job();
        server = new Process();
        server.StartInfo = new ProcessStartInfo(node, "\"" + Path.Combine(folder, "dashboard.mjs") + "\"") {
            WorkingDirectory = folder, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardError = true, RedirectStandardOutput = true
        };
        server.StartInfo.EnvironmentVariables["PORT"] = port.ToString();
        server.StartInfo.EnvironmentVariables["BAQ_USER_DATA"] = userDir;
        server.StartInfo.EnvironmentVariables["BAQ_INSTANCE"] = instance;
        server.StartInfo.EnvironmentVariables.Remove("NODE_OPTIONS");
        server.OutputDataReceived += Log;
        server.ErrorDataReceived += Log;
        try {
            server.Start();
            job.Assign(server);
            server.BeginOutputReadLine();
            server.BeginErrorReadLine();
        } catch {
            try { if (!server.HasExited) server.Kill(); } catch { }
            job.Dispose(); server.Dispose(); throw;
        }
        var menu = new ContextMenuStrip();
        openItem = new ToolStripMenuItem("Открыть Baq tester", null, delegate { OpenBrowser(); });
        openItem.Enabled = false;
        menu.Items.Add(openItem);
        menu.Items.Add("Наш Telegram-канал", null, delegate { Open("https://t.me/baqdesignTeam"); });
        menu.Items.Add("Папка настроек и отчётов", null, delegate { Open(userDir); });
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Выход", null, delegate { ExitThread(); });
        tray = new NotifyIcon {
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath), Visible = true,
            Text = "Baq tester — запуск…", ContextMenuStrip = menu
        };
        tray.DoubleClick += delegate { OpenBrowser(); };
        timer = new System.Windows.Forms.Timer { Interval = 250 };
        timer.Tick += Tick;
        timer.Start();
    }

    private static int FindPort() {
        var socket = new TcpListener(IPAddress.Loopback, 9321);
        try { socket.Start(); return 9321; }
        catch (SocketException) {
            var fallback = new TcpListener(IPAddress.Loopback, 0);
            try { fallback.Start(); return ((IPEndPoint)fallback.LocalEndpoint).Port; }
            finally { fallback.Stop(); }
        } finally { socket.Stop(); }
    }

    private void Log(object sender, DataReceivedEventArgs e) {
        if (String.IsNullOrEmpty(e.Data)) return;
        try {
            lock (logLock) {
                string file = Path.Combine(userDir, "launcher.log");
                if (File.Exists(file) && new FileInfo(file).Length > 1048576) File.WriteAllText(file, "");
                File.AppendAllText(file, DateTime.Now.ToString("s") + " " + e.Data + Environment.NewLine);
            }
        } catch { }
    }

    private bool IsReady() {
        try {
            var req = (HttpWebRequest)WebRequest.Create(url + "/api/app");
            req.Proxy = null; req.Timeout = 750; req.ReadWriteTimeout = 750;
            using (var response = req.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream())) {
                return reader.ReadToEnd().Contains("\"instance\":\"" + instance + "\"");
            }
        } catch { return false; }
    }

    private void Tick(object sender, EventArgs args) {
        if (quitEvent.WaitOne(0)) { ExitThread(); return; }
        if (server.HasExited) {
            MessageBox.Show("Сервер Baq tester завершился. Подробности: " + Path.Combine(userDir, "launcher.log"), "Baq tester");
            ExitThread(); return;
        }
        if (!ready) {
            if (probe != null && probe.IsCompleted) {
                ready = probe.Result; probe = null;
                if (ready) {
                    openItem.Enabled = true;
                    tray.Text = "Baq tester — работает";
                    File.WriteAllText(Path.Combine(userDir, "launcher-instance.json"), "{\"url\":\"" + url + "\",\"pid\":" + server.Id + "}");
                    if (openOnReady) OpenBrowser();
                }
            }
            if (!ready && probe == null) probe = Task.Run((Func<bool>)IsReady);
            if (!ready && (DateTime.UtcNow - start).TotalSeconds > 25) {
                MessageBox.Show("Не удалось запустить локальный сервер. Проверьте launcher.log в " + userDir, "Baq tester");
                ExitThread(); return;
            }
        }
        if (openEvent.WaitOne(0)) OpenBrowser();
    }

    private static void Open(string value) {
        try { Process.Start(new ProcessStartInfo(value) { UseShellExecute = true }); }
        catch (Exception error) { MessageBox.Show(error.Message, "Baq tester"); }
    }
    private void OpenBrowser() { if (ready && !closing) Open(url); }

    protected override void ExitThreadCore() {
        if (closing) return;
        closing = true; timer.Stop(); tray.Visible = false;
        try {
            if (!server.HasExited) {
                var req = (HttpWebRequest)WebRequest.Create(url + "/api/app/exit");
                req.Proxy = null; req.Method = "POST"; req.ContentLength = 0;
                req.Headers["X-Baq-Instance"] = instance; req.Timeout = 1500;
                using (req.GetResponse()) { }
                server.WaitForExit(12000);
            }
        } catch { }
        finally {
            job.Dispose(); server.Dispose(); timer.Dispose(); tray.Dispose();
            try { File.Delete(Path.Combine(userDir, "launcher-instance.json")); } catch { }
            base.ExitThreadCore();
        }
    }
}

// Windows Job keeps Node and its browser children tied to the launcher's lifetime.
internal sealed class Job : IDisposable {
    private IntPtr handle;
    internal Job() {
        handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
        var info = new ExtendedLimit(); info.BasicLimitInformation.LimitFlags = 0x2000;
        int size = Marshal.SizeOf(typeof(ExtendedLimit));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            Marshal.StructureToPtr(info, buffer, false);
            if (!SetInformationJobObject(handle, 9, buffer, (uint)size)) {
                Dispose(); throw new System.ComponentModel.Win32Exception();
            }
        } finally { Marshal.FreeHGlobal(buffer); }
    }
    internal void Assign(Process process) {
        if (!AssignProcessToJobObject(handle, process.Handle)) throw new System.ComponentModel.Win32Exception();
    }
    public void Dispose() { if (handle != IntPtr.Zero) { CloseHandle(handle); handle = IntPtr.Zero; } }
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimit {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] private struct IoCounters { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
    [StructLayout(LayoutKind.Sequential)] private struct ExtendedLimit {
        public BasicLimit BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
}
