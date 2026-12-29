import Foundation
import Combine

public protocol TokenStore {
    func loadToken() -> String?
}

public final class AuthService: ObservableObject {
    public init() {}

    public func login(email: String) -> Bool {
        return !email.isEmpty
    }
}
