import UIKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
  // React Native 0.86 still reads the key window from the app delegate (for
  // example when LogBox is dismissed), so SceneDelegate mirrors its window here.
  var window: UIWindow?

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    true
  }
}
