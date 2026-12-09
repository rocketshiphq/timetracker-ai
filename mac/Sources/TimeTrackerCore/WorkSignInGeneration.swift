/// A sign-in result stays current until a newer attempt starts or the user changes the connection.
public final class WorkSignInGeneration {
    private var generation = 0

    public init() {}

    public func advance() {
        generation += 1
    }

    public func freshnessCheck() -> () -> Bool {
        let expected = generation
        return { self.generation == expected }
    }
}
