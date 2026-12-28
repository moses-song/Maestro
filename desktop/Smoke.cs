using System;
using System.IO;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;

sealed partial class Shell
{
    void Fail(string message)
    {
        File.WriteAllText(Path.Combine(Program.Data, "result.txt"), "Failed: " + message);
        Environment.Exit(1);
    }

    async Task WaitFor(string expression)
    {
        for (int i = 0; i < 125; i++) {
            if (await web.CoreWebView2.ExecuteScriptAsync("Boolean(" + expression + ")") == "true") return;
            await Task.Delay(100);
        }
        throw new Exception(expression + "\n" + await web.CoreWebView2.ExecuteScriptAsync("document.body.innerText.slice(0,600)"));
    }

    async Task Snapshot(string name)
    {
        await Task.Delay(400);
        using (var file = File.Create(Path.Combine(Program.Data, name + ".png"))) {
            await web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, file);
        }
    }

    async void Smoke()
    {
        try {
            Environment.SetEnvironmentVariable("CODEX_HOME", Path.Combine(Program.Data, "empty"));
            Environment.SetEnvironmentVariable("CODEX_BIN", Path.Combine(Program.Data, "missing-codex.exe"));
            Environment.SetEnvironmentVariable("CLAUDE_BIN", Path.Combine(Program.Data, "missing-claude.exe"));
            Environment.SetEnvironmentVariable("PATH", Environment.SystemDirectory);
            await Task.Delay(300);
            if (!htmlReady) throw new Exception("WebView2 initialization failed");
            await WaitFor("document.querySelector('#demo')");
            await Snapshot("welcome");
            await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('#demo').click()");
            await WaitFor("document.querySelector('.home-switch') && document.querySelector('.open-task') && document.body.innerText.includes('체험 모드')");
            await Snapshot("demo");
            await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('#sidebar .brand button[aria-expanded=true]')?.click()");
            await WaitFor(@"(() => {
                const button = document.querySelector('#sidebar .brand button[aria-expanded=false]');
                if (!button || !button.innerText.includes('펼치기')) return false;
                const bar = document.querySelector('#sidebar').getBoundingClientRect();
                const box = button.getBoundingClientRect();
                return bar.left === 0 && bar.width > 0 && bar.width < 100 && bar.height === innerHeight
                    && box.width > 0 && box.top >= 0 && box.top < 32 && box.right <= bar.right
                    && document.querySelector('main').getBoundingClientRect().left >= bar.right;
            })()");
            await Snapshot("sidebar");
            await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('#sidebar .brand button').click()");
            await WaitFor("document.querySelector('#sidebar .brand button[aria-expanded=true]') && document.querySelector('#sidebar .projects').offsetWidth > 0");
            await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('.scrim')?.click()");
            await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('.primary.new').click()");
            await WaitFor("document.querySelector('form textarea')");
            await WaitFor("document.querySelector('form .approval-choice select')?.value === 'delegate'");
            await Snapshot("new-task");
            await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('form footer .secondary').click()");
            await WaitFor("!document.querySelector('form textarea')");
            await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('.home-switch').click()");
            await WaitFor("document.querySelector('#work')");
            await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('#work').click()");
            await WaitFor("document.querySelector('.home-switch') && document.body.innerText.includes('계정 연결') && !document.querySelector('.open-task')");
            await web.CoreWebView2.ExecuteScriptAsync("document.querySelector('.connection').click()");
            await WaitFor("document.querySelectorAll('.account-card').length === 2");
            await Snapshot("account");
            File.WriteAllText(Path.Combine(Program.Data,"result.txt"), "OK: welcome, demo tasks, return home, work without CLI");
            Stop(true);
        } catch (Exception e) { Fail(e.ToString()); }
    }
}
