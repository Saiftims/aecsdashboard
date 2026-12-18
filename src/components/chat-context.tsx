"use client";

import { usePathname } from "next/navigation";
import {
  createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode,
} from "react";
import { describeRoute, type WebPageContext } from "@/lib/chat-context";

type ContextOverride = Omit<WebPageContext, "pathname" | "pageTitle"> & {
  pathname: string;
  pageTitle?: string;
};

interface ChatContextStore {
  context: WebPageContext;
  setOverride: (next: ContextOverride | null) => void;
}

const ChatCtx = createContext<ChatContextStore | null>(null);

export function ChatContextProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname() || "/";
  const [override, setOverrideState] = useState<ContextOverride | null>(null);

  const setOverride = useCallback((next: ContextOverride | null) => {
    setOverrideState(next);
  }, []);

  const context = useMemo<WebPageContext>(() => {
    const base = describeRoute(pathname);
    const activeOverride = override && override.pathname === pathname ? override : null;
    const fallbackFirm = !activeOverride?.firm && base.firmId
      ? { companyId: base.firmId, name: `Firm ${base.firmId}` }
      : undefined;
    return {
      pathname,
      pageTitle: activeOverride?.pageTitle ?? base.pageTitle,
      badgeLabel: activeOverride?.badgeLabel ?? base.badgeLabel,
      summary: activeOverride?.summary,
      firm: activeOverride?.firm ?? fallbackFirm,
      activeFilters: activeOverride?.activeFilters,
      visibleMetrics: activeOverride?.visibleMetrics,
      visibleAccounts: activeOverride?.visibleAccounts,
      topPriorities: activeOverride?.topPriorities,
    };
  }, [pathname, override]);

  const value = useMemo(() => ({ context, setOverride }), [context, setOverride]);
  return <ChatCtx.Provider value={value}>{children}</ChatCtx.Provider>;
}

export function usePageChatContext(): WebPageContext {
  const store = useContext(ChatCtx);
  const pathname = usePathname() || "/";
  if (!store) {
    const base = describeRoute(pathname);
    return { pathname, pageTitle: base.pageTitle, badgeLabel: base.badgeLabel };
  }
  return store.context;
}

/** Register live page/filter/firm context from any client component. */
export function useRegisterChatContext(override: ContextOverride | null) {
  const store = useContext(ChatCtx);
  const serialized = override ? JSON.stringify(override) : "";
  useEffect(() => {
    if (!store) return;
    if (!serialized) {
      store.setOverride(null);
      return;
    }
    store.setOverride(JSON.parse(serialized) as ContextOverride);
    return () => store.setOverride(null);
  }, [store, serialized]);
}

/** Declarative Server-Component bridge to register firm/page context (e.g. on /firms/[id]). */
export function RegisterChatContext({ value }: { value: ContextOverride }) {
  useRegisterChatContext(value);
  return null;
}
