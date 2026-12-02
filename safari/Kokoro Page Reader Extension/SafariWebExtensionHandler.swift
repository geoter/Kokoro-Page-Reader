import AppKit
import Foundation
import SafariServices
import os.log

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    private let healthURL = URL(string: "http://127.0.0.1:41587/health")!
    private let wakeURL = URL(string: "kokororeader://wake")!
    private let logger = Logger(subsystem: "com.kokoro.Kokoro-Page-Reader.Extension", category: "NativeBridge")

    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.first as? NSExtensionItem
        let message: Any?
        if #available(macOS 11.0, *) {
            message = request?.userInfo?[SFExtensionMessageKey]
        } else {
            message = request?.userInfo?["message"]
        }

        guard let payload = message as? [String: Any],
              let action = payload["action"] as? String else {
            complete(context: context, body: ["ok": false, "error": "Invalid native message payload"])
            return
        }

        if action == "ENSURE_BACKEND" {
            Task { [weak self] in
                guard let self = self else { return }
                let reply = await self.ensureBackendRunning()
                self.complete(context: context, body: reply)
            }
            return
        }

        complete(context: context, body: ["ok": false, "error": "Unsupported native action: \(action)"])
    }

    private func complete(context: NSExtensionContext, body: [String: Any]) {
        let response = NSExtensionItem()
        if #available(macOS 11.0, *) {
            response.userInfo = [SFExtensionMessageKey: body]
        } else {
            response.userInfo = ["message": body]
        }
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }

    private func isServerHealthy() async -> Bool {
        var req = URLRequest(url: healthURL)
        req.httpMethod = "GET"
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.timeoutInterval = 1.0
        do {
            let (_, response) = try await URLSession.shared.data(for: req)
            if let http = response as? HTTPURLResponse {
                return http.statusCode == 200
            }
            return false
        } catch {
            return false
        }
    }

    private func openHostWakeURL() async -> Result<Void, Error> {
        if NSWorkspace.shared.urlForApplication(toOpen: wakeURL) == nil {
            let err = NSError(
                domain: "KokoroPageReader",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Kokoro Page Reader.app is not registered yet. Open Kokoro Page Reader.app once, then retry."]
            )
            return .failure(err)
        }

        return await withCheckedContinuation { continuation in
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            config.addsToRecentItems = false
            NSWorkspace.shared.open(wakeURL, configuration: config) { _, error in
                if let error = error {
                    continuation.resume(returning: .failure(error))
                } else {
                    continuation.resume(returning: .success(()))
                }
            }
        }
    }

    private func ensureBackendRunning() async -> [String: Any] {
        if await isServerHealthy() {
            return ["ok": true]
        }

        let openResult = await openHostWakeURL()
        if case .failure(let error) = openResult {
            logger.error("Failed to open host wake URL: \(error.localizedDescription, privacy: .public)")
            return [
                "ok": false,
                "error": "Could not launch Kokoro Page Reader.app (\(error.localizedDescription)). Open Kokoro Page Reader.app once, then retry."
            ]
        }

        let maxAttempts = 125 // 25 seconds @ 200 ms
        for _ in 0..<maxAttempts {
            if await isServerHealthy() {
                return ["ok": true]
            }
            try? await Task.sleep(nanoseconds: 200_000_000)
        }

        return [
            "ok": false,
            "error": "Timed out waiting for local Kokoro-82M server on 127.0.0.1:41587."
        ]
    }
}
