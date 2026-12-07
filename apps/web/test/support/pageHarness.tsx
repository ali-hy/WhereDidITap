// Mounts one page under a memory router with the real API client (MSW answers it), a
// QueryClient, English i18n and a given session store (test-architect, identity S-5).
import { QueryClientProvider } from "@tanstack/solid-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/solid-router";
import type { Component } from "solid-js";
import { vi } from "vitest";
import { ApiProvider } from "../../src/api/ApiProvider.js";
import { createApiClient } from "../../src/api/client.js";
import { createQueryClient } from "../../src/api/queryClient.js";
import { SessionProvider } from "../../src/identity/session/SessionProvider.js";
import type { SessionStore } from "../../src/identity/session/sessionStore.js";
import { renderWithI18n } from "./render.js";

/** A signed-out session store whose actions are spies. */
export function signedOutStore(): SessionStore {
  return {
    status: () => "signed_out",
    me: () => null,
    error: () => undefined,
    endedDuringBoot: () => false,
    ready: () => Promise.resolve("signed_out"),
    boot: vi.fn(() => Promise.resolve()),
    retry: vi.fn(() => Promise.resolve()),
    markSignedIn: vi.fn(() => Promise.resolve()),
    replaceMe: vi.fn(),
    signOut: vi.fn(() => Promise.resolve()),
  } as unknown as SessionStore;
}

/**
 * Mounts `component` at `path`, with `fragment` ("#t=…", or "" for none) in the address bar,
 * which is where F-154 reads it. Other paths the page may navigate to render nothing.
 */
export function mountPage(opts: {
  path: string;
  component: Component;
  fragment?: string;
  session?: SessionStore;
  otherPaths?: string[];
}): { unmount: () => void } {
  history.replaceState(null, "", `${opts.path}${opts.fragment ?? ""}`);
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const others = ["/", "/sign-in", "/forgot-password", ...(opts.otherPaths ?? [])].filter(
    (p) => p !== opts.path,
  );
  const routeTree = rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: opts.path, component: opts.component }),
    ...others.map((p) =>
      createRoute({ getParentRoute: () => rootRoute, path: p, component: () => null }),
    ),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [opts.path] }),
  });
  const queryClient = createQueryClient();
  const api = createApiClient({ buildNumber: 1 });
  const result = renderWithI18n(() => (
    <QueryClientProvider client={queryClient}>
      <ApiProvider api={api}>
        <SessionProvider store={opts.session ?? signedOutStore()}>
          <RouterProvider router={router} />
        </SessionProvider>
      </ApiProvider>
    </QueryClientProvider>
  ));
  return { unmount: result.unmount };
}
