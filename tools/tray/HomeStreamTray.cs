// Home Stream for Windows: runs the server in the background, with no console window, and shows an icon in the
// notification area by the clock. Right-click the icon to open Home Stream, copy the address for phones, restart,
// see the log, or quit. Double-click it to open Home Stream.
//
// Built by Install-HomeStream.cmd (tools\tray\install.ps1) with the C# compiler that comes with Windows
// (.NET Framework 4, C# 5), so nothing is downloaded. Keep this file ASCII and C# 5.
//
//   HomeStreamTray.exe --dir C:\HomeStream   start (if it already runs: open Home Stream in the browser)
//   HomeStreamTray.exe --restart             restart the server of the copy that runs
//   HomeStreamTray.exe --quit                stop the server and close the copy that runs
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Home Stream")]
[assembly: AssemblyProduct("Home Stream")]
[assembly: AssemblyDescription("Home Stream media server, running in the background")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace HomeStream
{
    static class Program
    {
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [STAThread]
        static int Main(string[] args)
        {
            bool quit = args.Contains("--quit");
            bool restart = args.Contains("--restart");
            bool created;
            using (var mutex = new Mutex(true, "Local\\HomeStreamTray", out created))
            {
                if (!created)
                {
                    // A copy runs already: pass the request on to it.
                    string name = quit ? Tray.QuitEvent : restart ? Tray.RestartEvent : Tray.OpenEvent;
                    EventWaitHandle ev;
                    if (EventWaitHandle.TryOpenExisting(name, out ev)) { ev.Set(); ev.Dispose(); }
                    return 0;
                }
                if (quit) return 0; // nothing to stop
                try { SetProcessDPIAware(); } catch { }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new Tray(AppDir(args), args.Contains("--installed")));
                GC.KeepAlive(mutex);
                return 0;
            }
        }

        // The Home Stream folder: --dir, else the one the installer noted, else this program's own folder.
        static string AppDir(string[] args)
        {
            string dir = null;
            for (int i = 0; i + 1 < args.Length; i++) if (args[i] == "--dir") dir = args[i + 1];
            if (string.IsNullOrEmpty(dir))
            {
                try
                {
                    using (var k = Registry.CurrentUser.OpenSubKey(Tray.SettingsKey))
                        if (k != null) dir = k.GetValue("AppDir") as string;
                }
                catch { }
            }
            if (string.IsNullOrEmpty(dir)) dir = AppDomain.CurrentDomain.BaseDirectory;
            return dir.Trim().Trim('"').TrimEnd('\\', '/');
        }
    }

    class Tray : ApplicationContext
    {
        public const string QuitEvent = "Local\\HomeStreamTray.Quit";
        public const string RestartEvent = "Local\\HomeStreamTray.Restart";
        public const string OpenEvent = "Local\\HomeStreamTray.Open";
        public const string SettingsKey = @"Software\HomeStream";
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string RunValue = "HomeStream";

        readonly string dir, dataDir, logPath;
        readonly int port;
        readonly NotifyIcon icon;
        readonly ToolStripMenuItem statusItem, phoneItem, startupItem;
        readonly System.Windows.Forms.Timer timer;
        readonly EventWaitHandle quitEv, restartEv, openEv;
        readonly object logLock = new object();
        readonly List<DateTime> crashes = new List<DateTime>();
        readonly DateTime startedAt = DateTime.Now;
        Process proc;
        StreamWriter log;
        DateTime startAt = DateTime.MaxValue;
        bool promoted, quitting;

        public Tray(string dir, bool installed)
        {
            this.dir = dir;
            dataDir = Path.Combine(dir, "data");
            logPath = Path.Combine(dataDir, "server.log");
            port = ReadPort();

            var menu = new ContextMenuStrip();
            statusItem = new ToolStripMenuItem("Home Stream") { Enabled = false };
            var open = new ToolStripMenuItem("Open Home Stream", null, delegate { OpenSite(); });
            open.Font = new Font(open.Font, FontStyle.Bold);
            phoneItem = new ToolStripMenuItem("Copy address for phones", null, delegate { CopyAddress(); });
            startupItem = new ToolStripMenuItem("Start when I sign in to Windows", null, delegate { ToggleStartup(); });
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(open);
            menu.Items.Add(phoneItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("Restart Home Stream", null, delegate { Restart(); }));
            menu.Items.Add(new ToolStripMenuItem("Show log", null, delegate { ShowLog(); }));
            menu.Items.Add(startupItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("Quit Home Stream", null, delegate { Quit(false); }));
            menu.Opening += delegate
            {
                startupItem.Checked = StartsWithWindows();
                phoneItem.Text = "Copy address for phones (" + PhoneAddress() + ")";
            };

            icon = new NotifyIcon();
            icon.Icon = LoadIcon();
            icon.Text = "Home Stream";
            icon.ContextMenuStrip = menu;
            icon.DoubleClick += delegate { OpenSite(); };
            icon.Visible = true;

            quitEv = new EventWaitHandle(false, EventResetMode.AutoReset, QuitEvent);
            restartEv = new EventWaitHandle(false, EventResetMode.AutoReset, RestartEvent);
            openEv = new EventWaitHandle(false, EventResetMode.AutoReset, OpenEvent);

            SystemEvents.SessionEnding += delegate { StopServer(); };
            Application.ApplicationExit += delegate { StopServer(); icon.Visible = false; };

            timer = new System.Windows.Forms.Timer();
            timer.Interval = 1000;
            timer.Tick += delegate { Tick(); };
            timer.Start();

            if (installed)
                icon.ShowBalloonTip(10000, "Home Stream is running",
                    "It runs in the background now and starts when you sign in to Windows. Right-click this icon to open it.",
                    ToolTipIcon.Info);
            StartServer();
        }

        // ---------------------------------------------------------------- the server

        void Tick()
        {
            if (quitEv.WaitOne(0)) { Quit(true); return; }
            if (restartEv.WaitOne(0)) Restart();
            if (openEv.WaitOne(0)) OpenSite();
            if (proc != null && Exited(proc)) OnServerExit();
            if (DateTime.Now >= startAt) { startAt = DateTime.MaxValue; StartServer(); }
            if (!promoted && (DateTime.Now - startedAt).TotalSeconds > 5) { promoted = true; PromoteIconOnce(); }
        }

        void StartServer()
        {
            if (proc != null || quitting) return;
            if (!File.Exists(Path.Combine(dir, "server.js")))
            {
                // Right after signing in, the drive Home Stream is on may not be ready yet.
                SetState("waiting for " + dir);
                startAt = DateTime.Now.AddSeconds(5);
                return;
            }
            string node = FindNode();
            if (node == null)
            {
                SetState("stopped: Node.js not found");
                icon.ShowBalloonTip(10000, "Home Stream can't start", "Node.js was not found. Install it from nodejs.org, then choose Restart Home Stream.", ToolTipIcon.Warning);
                return;
            }
            OpenLog();
            StopStrayServer();
            var psi = new ProcessStartInfo(node, "server.js");
            psi.WorkingDirectory = dir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            psi.EnvironmentVariables["HOMESTREAM_TRAY"] = "1";
            try
            {
                var p = new Process();
                p.StartInfo = psi;
                p.OutputDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
                p.ErrorDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                proc = p;
                Log("[tray] started Home Stream (process " + p.Id + ")");
                SetState("running");
            }
            catch (Exception ex)
            {
                proc = null;
                Log("[tray] could not start Home Stream: " + ex.Message);
                SetState("stopped: could not start");
            }
        }

        void OnServerExit()
        {
            int code = -1;
            try { code = proc.ExitCode; } catch { }
            try { proc.Dispose(); } catch { }
            proc = null;
            Log("[tray] Home Stream stopped by itself (exit code " + code + ")");
            crashes.Add(DateTime.Now);
            crashes.RemoveAll(t => (DateTime.Now - t).TotalMinutes > 3);
            if (crashes.Count >= 5)
            {
                SetState("stopped: see Show log");
                icon.ShowBalloonTip(10000, "Home Stream stopped",
                    "It stopped several times in a row. Right-click this icon and choose Show log to see why, or Restart Home Stream to try again.",
                    ToolTipIcon.Warning);
                return;
            }
            SetState("restarting...");
            startAt = DateTime.Now.AddSeconds(3);
        }

        void StopServer()
        {
            startAt = DateTime.MaxValue;
            var p = proc;
            proc = null;
            if (p == null) return;
            try
            {
                if (!p.HasExited)
                {
                    // A clean stop saves the library first (server.js listens for "stop" when HOMESTREAM_TRAY is set).
                    try { p.StandardInput.WriteLine("stop"); p.StandardInput.Close(); } catch { }
                    if (!p.WaitForExit(8000)) KillTree(p.Id);
                    p.WaitForExit(5000);
                }
            }
            catch { }
            try { p.Dispose(); } catch { }
            Log("[tray] stopped Home Stream");
            SetState("stopped");
        }

        void Restart()
        {
            StopServer();
            crashes.Clear();
            SetState("restarting...");
            startAt = DateTime.Now.AddSeconds(1);
        }

        void Quit(bool asked)
        {
            if (!asked && MessageBox.Show("Stop Home Stream? Phones and TVs can't play anything until it runs again.",
                    "Home Stream", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return;
            quitting = true;
            timer.Stop();
            StopServer();
            icon.Visible = false;
            ExitThread();
        }

        // A server started some other way (start.bat, an old startup entry) holds the port: stop it, and close the
        // console window it runs in.
        void StopStrayServer()
        {
            try
            {
                string pidFile = Path.Combine(dataDir, "server.pid");
                int pid;
                if (!File.Exists(pidFile) || !int.TryParse(File.ReadAllText(pidFile).Trim(), out pid)) return;
                Process p;
                try { p = Process.GetProcessById(pid); } catch { return; }
                // Only a node.exe running server.js: the number in server.pid may belong to another program by now.
                if (!p.ProcessName.Equals("node", StringComparison.OrdinalIgnoreCase)) return;
                if (!Regex.IsMatch(CommandLineOf(pid) ?? "", @"server\.js", RegexOptions.IgnoreCase)) return;
                int parent = ParentOf(pid);
                Log("[tray] stopping the Home Stream that was already running (process " + pid + ")");
                KillTree(pid);
                if (parent > 0)
                {
                    try
                    {
                        var pp = Process.GetProcessById(parent);
                        if (pp.ProcessName.Equals("cmd", StringComparison.OrdinalIgnoreCase)
                            && Regex.IsMatch(CommandLineOf(parent) ?? "", @"server\.js|start\.bat|Home ?Stream", RegexOptions.IgnoreCase))
                            pp.Kill();
                    }
                    catch { }
                }
                Thread.Sleep(1000);
            }
            catch { }
        }

        static bool Exited(Process p)
        {
            try { return p.HasExited; } catch { return true; }
        }

        static void KillTree(int pid)
        {
            try
            {
                var psi = new ProcessStartInfo("taskkill", "/PID " + pid + " /T /F");
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                using (var k = Process.Start(psi)) k.WaitForExit(10000);
            }
            catch { }
        }

        static int ParentOf(int pid)
        {
            object v = Wmi(pid, "ParentProcessId");
            return v == null ? 0 : Convert.ToInt32(v);
        }

        static string CommandLineOf(int pid)
        {
            return Wmi(pid, "CommandLine") as string;
        }

        static object Wmi(int pid, string field)
        {
            try
            {
                using (var s = new ManagementObjectSearcher("SELECT " + field + " FROM Win32_Process WHERE ProcessId=" + pid))
                    foreach (ManagementObject o in s.Get()) return o[field];
            }
            catch { }
            return null;
        }

        static string FindNode()
        {
            var dirs = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';').ToList();
            dirs.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs"));
            foreach (var d in dirs)
            {
                try
                {
                    string t = d.Trim().Trim('"');
                    if (t.Length == 0) continue;
                    string f = Path.Combine(Environment.ExpandEnvironmentVariables(t), "node.exe");
                    if (File.Exists(f)) return f;
                }
                catch { }
            }
            return null;
        }

        int ReadPort()
        {
            try
            {
                var m = Regex.Match(File.ReadAllText(Path.Combine(dir, "config.json")), "\"port\"\\s*:\\s*(\\d+)");
                if (m.Success) return int.Parse(m.Groups[1].Value);
            }
            catch { }
            return 8420;
        }

        // ---------------------------------------------------------------- the log (data\server.log)

        void OpenLog()
        {
            lock (logLock)
            {
                if (log != null) return;
                try
                {
                    Directory.CreateDirectory(dataDir);
                    var fi = new FileInfo(logPath);
                    if (fi.Exists && fi.Length > 5 * 1024 * 1024)
                    {
                        string old = Path.Combine(dataDir, "server.old.log");
                        if (File.Exists(old)) File.Delete(old);
                        File.Move(logPath, old);
                    }
                    log = new StreamWriter(new FileStream(logPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false));
                    log.AutoFlush = true;
                }
                catch { }
            }
        }

        void Log(string line)
        {
            lock (logLock)
            {
                if (log == null) return;
                try { log.WriteLine(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line); } catch { }
            }
        }

        // ---------------------------------------------------------------- menu actions

        void SetState(string s)
        {
            try
            {
                string tip = "Home Stream: " + s;
                statusItem.Text = tip;
                icon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
            }
            catch { }
        }

        void OpenSite()
        {
            try { Process.Start("http://localhost:" + port + "/"); } catch { }
        }

        void CopyAddress()
        {
            string a = PhoneAddress();
            try { Clipboard.SetText(a); } catch { }
            icon.ShowBalloonTip(5000, "Address copied", a + "  Open it in Safari or Chrome on a phone on the same Wi-Fi.", ToolTipIcon.None);
        }

        string PhoneAddress()
        {
            try
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    var props = ni.GetIPProperties();
                    // The network with a router (skips virtual adapters such as Hyper-V's).
                    if (!props.GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork && !g.Address.Equals(IPAddress.Any))) continue;
                    var a = props.UnicastAddresses.FirstOrDefault(u => u.Address.AddressFamily == AddressFamily.InterNetwork);
                    if (a != null) return "http://" + a.Address + ":" + port;
                }
            }
            catch { }
            return "http://localhost:" + port;
        }

        void ShowLog()
        {
            OpenLog();
            try { Process.Start("notepad.exe", "\"" + logPath + "\""); } catch { }
        }

        bool StartsWithWindows()
        {
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey(RunKey))
                    return k != null && k.GetValue(RunValue) != null;
            }
            catch { return false; }
        }

        void ToggleStartup()
        {
            try
            {
                using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (k.GetValue(RunValue) != null) k.DeleteValue(RunValue, false);
                    else k.SetValue(RunValue, "\"" + Application.ExecutablePath + "\" --dir \"" + dir + "\"");
                }
            }
            catch { }
        }

        // Windows 11 puts a new program's icon under the ^ arrow by the clock. Show ours on the taskbar once; if it's
        // hidden again later (Settings > Personalization > Taskbar > Other system tray icons), that choice stays.
        void PromoteIconOnce()
        {
            try
            {
                using (var flag = Registry.CurrentUser.CreateSubKey(SettingsKey))
                {
                    if (flag.GetValue("TrayPromoted") != null) return;
                    using (var root = Registry.CurrentUser.OpenSubKey(@"Control Panel\NotifyIconSettings"))
                    {
                        if (root == null) return; // Windows 10: icons are shown by default settings there
                        foreach (var name in root.GetSubKeyNames())
                        {
                            using (var k = root.OpenSubKey(name, true))
                            {
                                if (k == null) continue;
                                var path = k.GetValue("ExecutablePath") as string;
                                if (path == null || !path.EndsWith("\\HomeStreamTray.exe", StringComparison.OrdinalIgnoreCase)) continue;
                                k.SetValue("IsPromoted", 1, RegistryValueKind.DWord);
                                flag.SetValue("TrayPromoted", 1, RegistryValueKind.DWord);
                                return;
                            }
                        }
                    }
                }
            }
            catch { }
        }

        static Icon LoadIcon()
        {
            try
            {
                using (var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("HomeStream.ico"))
                    if (s != null) return new Icon(s, SystemInformation.SmallIconSize);
            }
            catch { }
            return SystemIcons.Application;
        }
    }
}
