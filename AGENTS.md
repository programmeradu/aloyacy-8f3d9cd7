# Dependency compatibility

- Pin the root `@tanstack/router-core` dependency to the version required by `@tanstack/react-router` and TanStack Start's core packages; differing root versions can break Nitro's second-stage SSR bundling when it resolves serialization exports.