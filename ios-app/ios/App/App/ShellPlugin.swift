import AuthenticationServices
import Capacitor
import GoogleSignIn
import Security
import UIKit
import UserNotifications

/// What the page needs from the iPhone; its other half is src/native.ts.
@objc(ShellPlugin)
class ShellPlugin: CAPPlugin, CAPBridgedPlugin, NotificationHandlerProtocol {
    let identifier = "ShellPlugin"
    let jsName = "Shell"
    let pluginMethods: [CAPPluginMethod] = [
        "setBar", "read", "write", "erase", "phone", "noticePermission", "askForNotices", "openSettings",
        "registerForNotices", "unregisterForNotices", "signInWithGoogle", "signInWithApple", "appleState", "share",
        "keptNames", "readKept", "writeKept", "eraseKept", "pullDone", "vibrate"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    struct Bar {
        let title: String
        let left: String
        let arrow: Bool
        let swipe: Bool
        let pull: Bool
    }
    var show: ((Bar) -> Void)?
    var endPull: (() -> Void)?

    override func load() {
        bridge?.notificationRouter.pushNotificationHandler = self
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(registered), name: .capacitorDidRegisterForRemoteNotifications, object: nil)
        center.addObserver(self, selector: #selector(notRegistered), name: .capacitorDidFailToRegisterForRemoteNotifications, object: nil)
        center.addObserver(self, selector: #selector(appleRevoked), name: ASAuthorizationAppleIDProvider.credentialRevokedNotification, object: nil)
        Self.loaded = self
        tellLink()
    }

    @objc func setBar(_ call: CAPPluginCall) {
        let bar = Bar(title: call.getString("title") ?? "", left: call.getString("left") ?? "",
                      arrow: call.getBool("arrow") ?? false, swipe: call.getBool("swipe") ?? false,
                      pull: call.getBool("pull") ?? false)
        DispatchQueue.main.async {
            self.show?(bar)
            call.resolve()
        }
    }

    /// The page was read again after it was pulled down, or could not be.
    @objc func pullDone(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.endPull?()
            call.resolve()
        }
    }

    /// What somebody sent is recorded.
    @objc func vibrate(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            call.resolve()
        }
    }

    // MARK: - Share sheet

    @objc func share(_ call: CAPPluginCall) {
        guard let url = URL(string: call.getString("url") ?? ""), url.scheme?.hasPrefix("http") == true else { return call.reject("no link") }
        DispatchQueue.main.async {
            // One on top of another cannot be shown, and would never answer.
            guard let screen = self.bridge?.viewController, screen.presentedViewController == nil else { return call.reject("cannot open") }
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            // Without a place to come from an iPad refuses it
            sheet.popoverPresentationController?.sourceView = screen.view
            sheet.popoverPresentationController?.sourceRect = CGRect(x: screen.view.bounds.midX, y: screen.view.bounds.midY, width: 0, height: 0)
            sheet.popoverPresentationController?.permittedArrowDirections = []
            screen.present(sheet, animated: true) { call.resolve() }
        }
    }

    // MARK: - Keychain

    private func item(_ call: CAPPluginCall) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword,
         kSecAttrService: Bundle.main.bundleIdentifier ?? "",
         kSecAttrAccount: call.getString("key") ?? ""]
    }

    /// The Keychain outlives the app. After deleting it and installing it again,
    /// perhaps by somebody else, nobody is signed in.
    private static let clearedAfterInstall: Void = {
        guard !UserDefaults.standard.bool(forKey: "installed") else { return }
        let status = SecItemDelete([kSecClass: kSecClassGenericPassword, kSecAttrService: Bundle.main.bundleIdentifier ?? ""] as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound { UserDefaults.standard.set(true, forKey: "installed") }
    }()

    @objc func read(_ call: CAPPluginCall) {
        _ = Self.clearedAfterInstall
        var query = item(call)
        query[kSecReturnData] = true
        var found: CFTypeRef?
        switch SecItemCopyMatching(query as CFDictionary, &found) {
        case errSecSuccess:
            guard let data = found as? Data, let value = String(data: data, encoding: .utf8) else { return call.reject("unreadable") }
            call.resolve(["value": value])
        // With nothing in it, not nothing at all: `resolve()` is undefined for the page.
        case errSecItemNotFound: call.resolve([:])
        // Not the same as nothing there: the phone may just be locked.
        case let status: call.reject("Keychain \(status)")
        }
    }

    @objc func write(_ call: CAPPluginCall) {
        _ = Self.clearedAfterInstall
        guard let data = call.getString("value")?.data(using: .utf8) else { return call.reject("nothing to write") }
        let kept: [CFString: Any] = [kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(item(call) as CFDictionary, kept as CFDictionary)
        if status == errSecItemNotFound { status = SecItemAdd(item(call).merging(kept) { $1 } as CFDictionary, nil) }
        status == errSecSuccess ? call.resolve() : call.reject("Keychain \(status)")
    }

    @objc func erase(_ call: CAPPluginCall) {
        let status = SecItemDelete(item(call) as CFDictionary)
        status == errSecSuccess || status == errSecItemNotFound ? call.resolve() : call.reject("Keychain \(status)")
    }

    // MARK: - Kept for without a connection

    /// The list of ledgers and the last ones that were opened, as the page writes them (src/keeping.ts).
    private static let keptFolder = URL.applicationSupportDirectory.appending(path: "Kept", directoryHint: .isDirectory)

    /// Only what a ledger is called by, or the list: nothing else ever becomes part of a path.
    private func keptFile(_ call: CAPPluginCall) -> URL? {
        guard let name = call.getString("name"),
              name == "trips" || name.range(of: "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\\z", options: .regularExpression) != nil else { return nil }
        return Self.keptFolder.appending(path: name + ".json", directoryHint: .notDirectory)
    }

    private func isMissing(_ error: Error) -> Bool {
        [CocoaError.Code.fileReadNoSuchFile, .fileNoSuchFile].contains((error as? CocoaError)?.code)
    }

    @objc func keptNames(_ call: CAPPluginCall) {
        do {
            let files = try FileManager.default.contentsOfDirectory(at: Self.keptFolder, includingPropertiesForKeys: nil)
            call.resolve(["names": files.filter { $0.pathExtension == "json" }.map { $0.deletingPathExtension().lastPathComponent }])
        } catch {
            isMissing(error) ? call.resolve(["names": [String]()]) : call.reject("locked")
        }
    }

    /// While the phone is locked these files cannot be read. That is never answered as if there was none.
    @objc func readKept(_ call: CAPPluginCall) {
        guard let file = keptFile(call) else { return call.reject("no such name") }
        do {
            call.resolve(["value": String(decoding: try Data(contentsOf: file), as: UTF8.self)])
        } catch {
            isMissing(error) ? call.resolve([:]) : call.reject("locked")
        }
    }

    @objc func writeKept(_ call: CAPPluginCall) {
        guard let file = keptFile(call), let data = call.getString("value")?.data(using: .utf8) else { return call.reject("nothing to write") }
        do {
            try FileManager.default.createDirectory(at: Self.keptFolder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
            // On the folder: a file that is replaced may lose it. Before anything is in there.
            var folder = Self.keptFolder, never = URLResourceValues()
            never.isExcludedFromBackup = true
            try folder.setResourceValues(never)
            try data.write(to: file, options: [.atomic, .completeFileProtection])
            call.resolve()
        } catch {
            call.reject("not written")
        }
    }

    /// One file, or without a name all of them.
    @objc func eraseKept(_ call: CAPPluginCall) {
        let one = call.getString("name") != nil
        guard let gone = one ? keptFile(call) : Self.keptFolder else { return call.reject("no such name") }
        do {
            try FileManager.default.removeItem(at: gone)
            call.resolve()
        } catch {
            isMissing(error) ? call.resolve() : call.reject("not erased")
        }
    }

    // MARK: - Notices

    private var waiting: [CAPPluginCall] = []

    /// Which of Apple's two services knows this phone. Only an app signed for
    /// development carries a profile that says so; TestFlight and the store have none.
    private var environment: String {
        #if targetEnvironment(simulator)
        return "sandbox"
        #else
        guard let path = Bundle.main.path(forResource: "embedded", ofType: "mobileprovision"),
              let profile = try? String(contentsOfFile: path, encoding: .isoLatin1) else { return "production" }
        let development = "<key>aps-environment</key>\\s*<string>development</string>"
        return profile.range(of: development, options: .regularExpression) == nil ? "production" : "sandbox"
        #endif
    }

    private func info(_ key: String) -> String { Bundle.main.object(forInfoDictionaryKey: key) as? String ?? "" }

    @objc func phone(_ call: CAPPluginCall) {
        call.resolve([
            "version": "\(info("CFBundleShortVersionString")) (\(info("CFBundleVersion")))",
            "environment": environment,
            "google": !info("GIDClientID").isEmpty,
            "apple": mayUseApple
        ])
    }

    @objc func noticePermission(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .notDetermined: call.resolve(["state": "prompt"])
            case .denied: call.resolve(["state": "denied"])
            default: call.resolve(["state": "granted"])
            }
        }
    }

    @objc func askForNotices(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, _ in
            call.resolve(["state": granted ? "granted" : "denied"])
        }
    }

    /// The page with the notices of this app. Somebody who refused once is never asked again by iOS.
    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else { return call.reject("cannot open") }
            UIApplication.shared.open(url) { $0 ? call.resolve() : call.reject("cannot open") }
        }
    }

    @objc func registerForNotices(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.waiting.append(call)
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    @objc func unregisterForNotices(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            UIApplication.shared.unregisterForRemoteNotifications()
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
            call.resolve()
        }
    }

    @objc private func registered(_ notification: Notification) {
        guard let data = notification.object as? Data else { return }
        let token = data.map { String(format: "%02x", $0) }.joined()
        waiting.forEach { $0.resolve(["token": token]) }
        waiting = []
    }

    @objc private func notRegistered(_ notification: Notification) {
        waiting.forEach { $0.reject("not registered") }
        waiting = []
    }

    /// The app is open: the page loads its data again instead of showing a banner.
    func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
        tell(notification, opened: false)
        return []
    }

    func didReceive(response: UNNotificationResponse) {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
        tell(response.notification, opened: true)
    }

    private func tell(_ notification: UNNotification, opened: Bool) {
        let url = notification.request.content.userInfo["url"] as? String ?? ""
        // Kept until the page listens: a tap may have started the app.
        notifyListeners("notice", data: ["url": url, "opened": opened], retainUntilConsumed: true)
    }

    // MARK: - Links

    private static weak var loaded: ShellPlugin?
    /// The last link that was opened, until there is a plugin to tell: it may have started the app.
    private static var link: URL?

    /// What is a link to an invite the page decides (src/links.ts). Never write one to the log: whoever has it can join.
    static func open(_ url: URL) {
        link = url
        loaded?.tellLink()
    }

    private func tellLink() {
        guard let url = Self.link else { return }
        Self.link = nil
        // Kept until the page listens, like a notice.
        notifyListeners("link", data: ["url": url.absoluteString], retainUntilConsumed: true)
    }

    // MARK: - Google

    @objc func signInWithGoogle(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard !self.info("GIDClientID").isEmpty, let nonce = call.getString("nonce"), let screen = self.bridge?.viewController else {
                return call.reject("Google is not set up", "NOT_SET_UP")
            }
            GIDSignIn.sharedInstance.signIn(withPresenting: screen, hint: nil, additionalScopes: nil, nonce: nonce) { result, error in
                if let token = result?.user.idToken?.tokenString {
                    call.resolve(["idToken": token])
                } else {
                    call.reject("not signed in", (error as? GIDSignInError)?.code == .canceled ? "CANCELLED" : "FAILED")
                }
                // Our own login is all that is kept.
                GIDSignIn.sharedInstance.signOut()
            }
        }
    }

    // MARK: - Apple

    /// Only the Release configuration is signed with App.entitlements.
    private var mayUseApple: Bool {
        #if DEBUG
        return false
        #else
        return true
        #endif
    }

    private var appleCall: CAPPluginCall?

    @objc func signInWithApple(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.mayUseApple, let nonce = call.getString("nonce") else { return call.reject("Apple is not set up", "NOT_SET_UP") }
            guard self.appleCall == nil, self.bridge?.viewController?.view.window != nil else { return call.reject("cannot open", "FAILED") }
            self.appleCall = call
            let request = ASAuthorizationAppleIDProvider().createRequest()
            request.requestedScopes = [.fullName, .email]
            request.nonce = nonce
            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = self
            controller.presentationContextProvider = self
            controller.performRequests()
        }
    }

    @objc func appleState(_ call: CAPPluginCall) {
        ASAuthorizationAppleIDProvider().getCredentialState(forUserID: call.getString("user") ?? "") { state, error in
            // An error comes together with a state that means nothing.
            if error != nil { return call.reject("Apple does not say") }
            switch state {
            case .authorized: call.resolve(["state": "authorized"])
            case .revoked: call.resolve(["state": "revoked"])
            case .notFound: call.resolve(["state": "notFound"])
            default: call.resolve(["state": "unknown"])
            }
        }
    }

    @objc private func appleRevoked(_ notification: Notification) {
        notifyListeners("appleRevoked", data: [:], retainUntilConsumed: true)
    }
}

extension ShellPlugin: ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        bridge?.viewController?.view.window ?? ASPresentationAnchor()
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        let call = appleCall
        appleCall = nil
        guard let person = authorization.credential as? ASAuthorizationAppleIDCredential,
              let token = person.identityToken.flatMap({ String(data: $0, encoding: .utf8) }) else {
            call?.reject("not signed in", "FAILED")
            return
        }
        call?.resolve([
            "idToken": token,
            "code": person.authorizationCode.flatMap { String(data: $0, encoding: .utf8) } ?? "",
            "name": person.fullName.map { PersonNameComponentsFormatter().string(from: $0) } ?? "",
            "user": person.user
        ])
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        let call = appleCall
        appleCall = nil
        call?.reject("not signed in", (error as? ASAuthorizationError)?.code == .canceled ? "CANCELLED" : "FAILED")
    }
}
