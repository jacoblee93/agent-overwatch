import SwiftUI
import UserNotifications
import WatchKit

@Observable
@MainActor
final class Router {
    static let shared = Router()
    var path = NavigationPath()

    func open(_ route: Route) {
        path = NavigationPath()
        path.append(route)
    }
}

final class AppDelegate: NSObject, WKApplicationDelegate, UNUserNotificationCenterDelegate {
    func applicationDidFinishLaunching() {
        PhoneLink.shared.activate() // pairing codes from the iPhone app
        Notifier.setUp(delegate: self)
        WKApplication.shared().registerForRemoteNotifications()
    }

    func didRegisterForRemoteNotifications(withDeviceToken deviceToken: Data) {
        Task { @MainActor in AppModel.shared.didRegisterForPush(deviceToken: deviceToken) }
    }

    func didFailToRegisterForRemoteNotificationsWithError(_ error: Error) {
        // No push (e.g. the simulator, or no aps-environment entitlement): local notifications still work.
    }

    /// A push from a bridge: refresh so the inbox, agent ring and complication catch up.
    func didReceiveRemoteNotification(_ userInfo: [AnyHashable: Any]) async -> WKBackgroundFetchResult {
        await AppModel.shared.refreshAll()
        return .newData
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        if let route = await Notifier.handle(response) {
            await MainActor.run { Router.shared.open(route) }
        }
    }
}

@main
struct AgentOverwatchApp: App {
    @WKApplicationDelegateAdaptor private var delegate: AppDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = AppModel.shared
    @State private var router = Router.shared

    var body: some Scene {
        WindowGroup {
            NavigationStack(path: $router.path) {
                RootView()
                    .navigationDestination(for: Route.self) { route in
                        RouteView(route: route)
                    }
            }
            .environment(model)
            .environment(router)
        }
        // `initial: true` so polling also starts when the app launches straight into `.active`.
        .onChange(of: scenePhase, initial: true) { _, phase in
            model.setActive(phase == .active)
        }
        .backgroundTask(.appRefresh) { _ in
            await AppModel.shared.backgroundRefresh()
        }
    }
}

struct RouteView: View {
    let route: Route

    var body: some View {
        switch route {
        case let .thread(hostID, threadID): ThreadDetailView(hostID: hostID, threadID: threadID)
        case let .input(hostID, request): PendingInputView(hostID: hostID, request: request)
        case let .outsideThread(hostID, thread): OutsideThreadView(hostID: hostID, thread: thread)
        case .threads: ThreadListView()
        case .newThread: NewThreadView()
        case let .newThreadSeeded(seed): NewThreadView(seed: seed)
        case .linear: LinearListView()
        case let .linearIssue(hostID, issue): LinearIssueView(hostID: hostID, issue: issue)
        case .github: PullRequestListView()
        case let .pullRequest(hostID, pr): PullRequestView(hostID: hostID, pr: pr)
        case .hosts: HostsView()
        case .addHost: AddHostView()
        case .project: ProjectPickerView()
        case let .repairHost(id): AddHostView(repairing: id)
        }
    }
}
