using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
[assembly: AssemblyTitle("Maestro")]
[assembly: AssemblyProduct("Maestro")]
[assembly: AssemblyCompany("moses-song")]
[assembly: AssemblyVersion("0.2.0.0")]
[assembly: AssemblyFileVersion("0.2.0.0")]

static class Program
{
    public static readonly string App = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "app");
#if SMOKE
    public static readonly string Data = Environment.GetEnvironmentVariable("MAESTRO_SMOKE_DIR");
#else
    public static readonly string Data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Maestro");
#endif

    [STAThread]
    public static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        bool first;
        using (var guard = new Mutex(true, @"Local\Maestro.Desktop.v1", out first))
        {
            if (!first) {
                MessageBox.Show("이미 열려 있는 Maestro 창을 확인하세요.", "Maestro");
                return 0;
            }
            try {
                AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs e) {
                    var name = new AssemblyName(e.Name).Name;
                    if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
                    return Assembly.LoadFrom(Path.Combine(App, name + ".dll"));
                };
                if (!File.Exists(Path.Combine(App, "node.exe")) || !File.Exists(Path.Combine(App, "welcome.html"))
                    || !File.Exists(Path.Combine(App, "dist", "index.html")))
                    throw new FileNotFoundException();
                Application.Run(new Shell(args));
                return Environment.ExitCode;
            } catch (Exception) {
                MessageBox.Show("Maestro를 시작할 수 없습니다. ZIP 전체를 풀고 Maestro.exe와 app 폴더를 같은 위치에 두세요.", "Maestro");
                return 1;
            }
        }
    }
}

sealed partial class Shell : Form
{
    WebView2 web;
    Process server;
    readonly string welcome = new Uri(Path.Combine(Program.App, "welcome.html")).AbsoluteUri;
    string origin;
    bool demo, stopping, exiting, htmlReady;
    readonly string initial;
    readonly System.Windows.Forms.Timer deadline = new System.Windows.Forms.Timer { Interval = 20000 };
    const string Title = "Maestro";

    public Shell(string[] args)
    {
        initial = args.Length == 1 ? args[0] : "";
        Text = Title;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(245,247,252);
        Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        MinimumSize = new Size(720,520);
        var area = Screen.FromPoint(Cursor.Position).WorkingArea;
        Size = new Size(Math.Min(1330, area.Width - 32), Math.Min(880, area.Height - 32));
        deadline.Tick += delegate {
            deadline.Stop();
            if (server != null && origin == null) {
                Alert("시작이 지연되고 있습니다. 압축을 모두 풀었는지 확인한 뒤 다시 실행하세요.");
                Stop(false);
            }
        };
        Shown += Initialize;
        FormClosing += delegate(object sender, FormClosingEventArgs e) {
            if (server != null && e.CloseReason == CloseReason.UserClosing) {
                e.Cancel = true;
                Stop(true);
            }
        };
        FormClosed += delegate {
            deadline.Dispose();
            if (server != null) server.StandardInput.Close();
        };
    }

    async void Initialize(object sender, EventArgs args)
    {
        try {
            CoreWebView2Environment.SetLoaderDllFolderPath(Program.App);
            web = new WebView2 { Dock = DockStyle.Fill };
            Controls.Add(web);
            var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Program.Data, "WebView"));
            await web.EnsureCoreWebView2Async(env);
            var core = web.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreHostObjectsAllowed = false;
            core.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs e) {
                e.Handled = true;
                if (e.IsUserInitiated) External(e.Uri);
            };
            core.NavigationStarting += delegate(object s, CoreWebView2NavigationStartingEventArgs e) {
                if ((origin == null && e.Uri == welcome) || (origin != null && e.Uri.StartsWith(origin, StringComparison.Ordinal))) return;
                e.Cancel = true;
                if (e.IsUserInitiated) External(e.Uri);
            };
            core.WebMessageReceived += delegate(object s, CoreWebView2WebMessageReceivedEventArgs e) {
                string msg;
                try { msg = e.TryGetWebMessageAsString(); } catch { return; }
                if (server == null && e.Source == welcome && (msg == "demo" || msg == "work")) StartMode(msg == "demo");
                else if (msg == "home" && origin != null && e.Source.StartsWith(origin, StringComparison.Ordinal)) Stop(false);
            };
            htmlReady = true;
        } catch (Exception) {
            if (web != null) { web.Dispose(); web = null; }
        }
#if SMOKE
        Smoke();
#endif
        if (initial == "--demo" || initial == "--work") StartMode(initial == "--demo");
        else Home();
    }

    void Home()
    {
        Text = Title;
        if (htmlReady) {
            web.CoreWebView2.Navigate(welcome);
            return;
        }
        // No WebView2 on this PC. Keep the launcher visible to manage the local browser session.
        Controls.Clear();
        var panel = new FlowLayoutPanel { AutoSize = true, FlowDirection = FlowDirection.TopDown, WrapContents = false };
        panel.Font = new Font("Malgun Gothic", 11);
        panel.Controls.Add(new Label { Text = "Maestro", AutoSize = true, Font = new Font("Segoe UI", 26, FontStyle.Bold) });
        panel.Controls.Add(new Label { Text = "기본 브라우저에서 열립니다. 사용 중에는 이 창을 열어 두세요.", AutoSize = true, Margin = new Padding(3,12,3,22) });
        var work = new Button { Text = "내 업무 열기", Width = 460, Height = 50 };
        var sandbox = new Button { Text = "체험 모드", Width = 460, Height = 50 };
        work.Click += delegate { StartMode(false); };
        sandbox.Click += delegate { StartMode(true); };
        panel.Controls.Add(work);
        panel.Controls.Add(sandbox);
        var box = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 1 };
        panel.Anchor = AnchorStyles.None;
        box.Controls.Add(panel);
        Controls.Add(box);
    }

    static void External(string value)
    {
        Uri u;
        if (!Uri.TryCreate(value, UriKind.Absolute, out u) || (u.Scheme != "https" && u.Scheme != "http")) return;
        try { Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true }); } catch { }
    }

    void StartMode(bool preview)
    {
        if (server != null) {
            if (origin != null && !htmlReady) External(origin);
            return;
        }
        demo = preview;
        var info = new ProcessStartInfo(Path.Combine(Program.App, "node.exe"), preview ? "server/preview.mjs" : "server/index.mjs");
        info.WorkingDirectory = Program.App;
        info.CreateNoWindow = true;
        info.UseShellExecute = false;
        info.RedirectStandardInput = info.RedirectStandardOutput = info.RedirectStandardError = true;
        info.StandardOutputEncoding = Encoding.UTF8;
        info.EnvironmentVariables["MAESTRO_DESKTOP"] = "1";
        info.EnvironmentVariables["MAESTRO_DATA_DIR"] = Path.Combine(Program.Data, "data");
        info.EnvironmentVariables.Remove("NODE_OPTIONS");
        info.EnvironmentVariables.Remove("NODE_PATH");
        var child = new Process { StartInfo = info, EnableRaisingEvents = true };
        child.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) {
            if (e.Data != null) OnUI(delegate { if (server == child) OnMessage(e.Data); });
        };
        child.ErrorDataReceived += delegate { };
        child.Exited += delegate { OnUI(delegate { Ended(child); }); };
        server = child;
        try {
            child.Start();
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            deadline.Start();
        } catch {
            child.Dispose();
            server = null;
            Alert("실행 환경을 찾지 못했습니다. ZIP 전체를 다시 풀어 주세요.");
            Home();
        }
    }

    void OnUI(Action callback) {
        if (!IsDisposed && IsHandleCreated) BeginInvoke(callback);
    }

    async void OnMessage(string line)
    {
        if (line == "MAESTRO_BUSY") {
            stopping = exiting = false;
            Alert("진행 중이거나 대기 중인 업무가 있습니다. 업무를 마치거나 대기를 취소한 뒤 다시 시도하세요.");
            return;
        }
        int port;
        const string prefix = "MAESTRO_READY ";
        if (stopping || origin != null || !line.StartsWith(prefix) ||
            !Int32.TryParse(line.Substring(prefix.Length), out port) || port < 1 || port > 65535) return;
        var current = server;
        var url = "http://127.0.0.1:" + port + "/";
        try {
            var request = (HttpWebRequest)WebRequest.Create(url);
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            using (var response = (HttpWebResponse)await request.GetResponseAsync()) {
                if (response.StatusCode != HttpStatusCode.OK) throw new InvalidOperationException();
            }
            if (server != current || stopping) return;
            deadline.Stop();
            origin = url;
            Text = demo ? "Maestro · 체험 모드" : "Maestro · 내 업무";
            if (htmlReady) web.CoreWebView2.Navigate(url);
            else {
                Controls.Clear();
                var back = new Button { Dock = DockStyle.Fill, Text = "브라우저에서 열렸습니다. 시작 화면으로 돌아가기", Font = new Font("Malgun Gothic",12) };
                back.Click += delegate { Stop(false); };
                Controls.Add(back);
                External(url);
            }
        } catch {
            if (server == current) {
                Alert("대시보드 준비를 확인하지 못했습니다. 다시 시도하세요.");
                Stop(false);
            }
        }
    }

    void Stop(bool quit)
    {
        if (server == null || stopping) return;
        stopping = true;
        exiting = quit;
        try { server.StandardInput.WriteLine("close"); server.StandardInput.Flush(); }
        catch (IOException) { }
        catch (InvalidOperationException) { }
    }

    void Ended(Process child)
    {
        if (server != child) return;
        deadline.Stop();
        child.Dispose();
        server = null;
        origin = null;
        if (!stopping) Alert("로컬 서버가 중지되었습니다. 다시 시작해 주세요.");
        stopping = false;
        if (exiting) Close();
        else Home();
    }

#if SMOKE
    void Alert(string text) { Fail(text); }
#else
    void Alert(string text) { MessageBox.Show(this, text, "Maestro", MessageBoxButtons.OK, MessageBoxIcon.Information); }
#endif
}
