import Cocoa
import Darwin
import Foundation

@main
class AppDelegate: NSObject, NSApplicationDelegate {
    private let lifecycleQueue = DispatchQueue(label: "com.kokoro.Kokoro-Page-Reader.lifecycle")
    private var processGeneration: UInt64 = 0
    private var activeProcess: Process?
    private var wakePending = false
    private var launchedViaWakeURL = false
    private var onboardingWindowVisible = false

    func applicationWillFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
            guard let self = self else { return }
            if !self.launchedViaWakeURL && self.processGeneration == 0 {
                self.showOnboardingWindow()
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            showOnboardingWindow()
        }
        return true
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            guard let scheme = url.scheme?.lowercased(),
                  scheme == "kokororeader",
                  url.host?.lowercased() == "wake" else {
                continue
            }
            launchedViaWakeURL = true
            if !onboardingWindowVisible {
                NSApp.setActivationPolicy(.accessory)
                for window in NSApp.windows {
                    window.orderOut(nil)
                }
            }
            handleWakeRequest()
            break
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        var keepAlive = false
        lifecycleQueue.sync {
            keepAlive = launchedViaWakeURL || wakePending || (activeProcess?.isRunning == true)
        }
        return !keepAlive
    }

    func applicationWillTerminate(_ notification: Notification) {
        lifecycleQueue.sync {
            if let proc = activeProcess, proc.isRunning {
                proc.terminate()
            }
            activeProcess = nil
        }
    }

    private func showOnboardingWindow() {
        onboardingWindowVisible = true
        NSApp.setActivationPolicy(.regular)
        if let window = NSApp.windows.first {
            window.makeKeyAndOrderFront(nil)
        }
        NSApp.activate(ignoringOtherApps: true)
    }

    private func resolvePythonExecutable() -> String {
        if let override = ProcessInfo.processInfo.environment["KOKORO_PYTHON"], !override.isEmpty {
            return override
        }
        if let resourceURL = Bundle.main.resourceURL {
            let bundled = resourceURL.appendingPathComponent("kokoro-runtime/bin/python3.12").path
            if FileManager.default.isExecutableFile(atPath: bundled) {
                return bundled
            }
            let bundledAlt = resourceURL.appendingPathComponent("kokoro-runtime/bin/python3").path
            if FileManager.default.isExecutableFile(atPath: bundledAlt) {
                return bundledAlt
            }
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Projects/kokoro-tts/.venv/bin/python")
            .path
    }

    private func isPort41587Bound() -> Bool {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        if fd < 0 {
            return false
        }
        defer { Darwin.close(fd) }

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(41587).bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")

        let result = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return result == 0
    }

    private func checkHealth200() -> Bool {
        guard let url = URL(string: "http://127.0.0.1:41587/health") else {
            return false
        }
        let sem = DispatchSemaphore(value: 0)
        var ok = false
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.timeoutInterval = 1.0
        URLSession.shared.dataTask(with: req) { _, response, _ in
            if let http = response as? HTTPURLResponse, http.statusCode == 200 {
                ok = true
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 1.5)
        return ok
    }

    private func handleWakeRequest() {
        lifecycleQueue.async { [weak self] in
            guard let self = self else { return }
            if self.wakePending {
                return
            }
            if let existing = self.activeProcess, existing.isRunning, self.checkHealth200() {
                return
            }

            self.wakePending = true
            self.processGeneration &+= 1
            let myGeneration = self.processGeneration

            if let oldProc = self.activeProcess, oldProc.isRunning {
                oldProc.waitUntilExit()
                self.activeProcess = nil
            }

            let deadline = Date().addingTimeInterval(10.0)
            while self.isPort41587Bound() && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }

            defer {
                self.wakePending = false
            }

            guard let serverScriptURL = Bundle.main.url(forResource: "kokoro_server", withExtension: "py") else {
                NSLog("Kokoro Page Reader: missing bundled kokoro_server.py resource")
                return
            }
            let pythonPath = self.resolvePythonExecutable()
            guard FileManager.default.isExecutableFile(atPath: pythonPath) else {
                NSLog("Kokoro Page Reader: Python executable not found at %@", pythonPath)
                return
            }

            let process = Process()
            process.executableURL = URL(fileURLWithPath: pythonPath)
            process.arguments = [serverScriptURL.path]

            var env = ProcessInfo.processInfo.environment
            env["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"
            env["PYTHONDONTWRITEBYTECODE"] = "1"
            env["PYTHONNOUSERSITE"] = "1"
            process.environment = env
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice

            process.terminationHandler = { [weak self] finishedProc in
                guard let self = self else { return }
                self.lifecycleQueue.async {
                    if self.activeProcess === finishedProc {
                        self.activeProcess = nil
                    }
                    let isCurrent = (self.processGeneration == myGeneration)
                    let shouldExit = isCurrent && !self.wakePending
                    DispatchQueue.main.async {
                        if shouldExit && !self.onboardingWindowVisible {
                            NSApp.terminate(nil)
                        }
                    }
                }
            }

            do {
                try process.run()
                self.activeProcess = process
            } catch {
                NSLog("Kokoro Page Reader: failed to launch server: %@", error.localizedDescription)
            }
        }
    }
}
