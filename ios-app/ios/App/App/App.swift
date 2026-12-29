import SwiftUI
import GoogleSignIn

@main
struct ShareMoneyApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        WindowGroup {
            Screen()
                .ignoresSafeArea()
                // The way back from signing in with Google. No other links open the app.
                .onOpenURL { _ = GIDSignIn.sharedInstance.handle($0) }
        }
    }
}

private struct Screen: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> UINavigationController {
        UINavigationController(rootViewController: ShellViewController())
    }

    func updateUIViewController(_ controller: UINavigationController, context: Context) {}
}
