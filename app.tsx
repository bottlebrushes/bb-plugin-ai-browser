import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type TouchEvent,
  type WheelEvent,
} from "react";
import {
  definePluginApp,
  useBbNavigate,
  useRpc,
  type PluginThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";

const DESKTOP_WIDTH = 1280;
const DESKTOP_HEIGHT = 800;
const MOBILE_WIDTH = 390;
const MOBILE_HEIGHT = 844;

function isClientMobile(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Android|iPhone|iPad|iPod|Mobile|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua);
}

interface TabParams {
  tabId?: string;
  threadId?: string;
  initialUrl?: string;
}

function parseTabParams(params: unknown): TabParams {
  let pObj = params;
  if (typeof pObj === "string") {
    try {
      pObj = JSON.parse(pObj);
    } catch {}
  }
  if (pObj && typeof pObj === "object") {
    const p = pObj as Record<string, unknown>;
    return {
      tabId: typeof p.tabId === "string" ? p.tabId : undefined,
      threadId: typeof p.threadId === "string" ? p.threadId : undefined,
      initialUrl: typeof p.initialUrl === "string" ? p.initialUrl : (typeof p.url === "string" ? p.url : undefined),
    };
  }
  return {};
}

function AiBrowserPanel({ threadId, params }: PluginThreadPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const { openThreadPanel } = useBbNavigate();
  const parsed = parseTabParams(params);
  const [fallbackId] = useState(() => `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const tabId = parsed.tabId || `${threadId}:${fallbackId}`;

  const [url, setUrl] = useState(parsed.initialUrl || "https://www.google.com");
  const [inputUrl, setInputUrl] = useState(parsed.initialUrl || "https://www.google.com");

  useEffect(() => {
    if (parsed.initialUrl) {
      setUrl(parsed.initialUrl);
      setInputUrl(parsed.initialUrl);
    }
  }, [parsed.tabId, parsed.initialUrl]);

  const [title, setTitle] = useState("AI Browser");
  const [connected, setConnected] = useState(false);
  const [boxStopped, setBoxStopped] = useState(false);
  const [isNavigating, setIsNavigating] = useState(false);
  const [mobileMode, setMobileMode] = useState(false);
  const lastImageRef = useRef<HTMLImageElement | null>(null);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() => {
    if (typeof window !== "undefined") {
      const w = window.innerWidth ? Math.floor(window.innerWidth / 2) * 2 : DESKTOP_WIDTH;
      const h = window.innerHeight ? Math.floor(window.innerHeight / 2) * 2 : DESKTOP_HEIGHT;
      return { width: Math.max(320, w), height: Math.max(240, h) };
    }
    return { width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT };
  });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const hiddenInputRef = useRef<HTMLInputElement | null>(null);
  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const wheelAccumulatorRef = useRef<{
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
    timer: number | undefined;
  }>({
    x: 0,
    y: 0,
    deltaX: 0,
    deltaY: 0,
    timer: undefined,
  });
  const drawFrame = useCallback((img: HTMLImageElement) => {
    const canvas = canvasRef.current;
    if (!canvas || !img || !img.naturalWidth || !img.naturalHeight) return;
    if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0);
  }, []);
  // Dynamically synchronize container size to browser viewport
  const updateSize = useCallback((w: number, h: number) => {
    let targetW = Math.max(320, Math.floor(w));
    let targetH = Math.max(240, Math.floor(h));
    targetW = Math.floor(targetW / 2) * 2;
    targetH = Math.floor(targetH / 2) * 2;

    const dpr = typeof window !== "undefined" ? Math.min(Math.max(window.devicePixelRatio || 1, 2), 3) : 2;
    setViewportSize((prev) => {
      if (Math.abs(prev.width - targetW) < 4 && Math.abs(prev.height - targetH) < 4) {
        return prev;
      }
      return { width: targetW, height: targetH };
    });

    void rpc.call("setViewport", {
      mobile: false,
      width: targetW,
      height: targetH,
      deviceScaleFactor: dpr,
      tabId,
      threadId,
    }).catch(() => {});
  }, [rpc, tabId, threadId]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let resizeTimer: number | undefined;
    let isFirst = true;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width <= 0 || height <= 0) continue;

        if (isFirst) {
          isFirst = false;
          updateSize(width, height);
        } else {
          clearTimeout(resizeTimer);
          resizeTimer = window.setTimeout(() => {
            updateSize(width, height);
          }, 120);
        }
      }
    });

    ro.observe(container);

    const checkInitial = () => {
      const c = containerRef.current;
      if (c && c.clientWidth > 0 && c.clientHeight > 0) {
        updateSize(c.clientWidth, c.clientHeight);
      }
    };

    checkInitial();
    const rafId = requestAnimationFrame(checkInitial);
    const initTimer = window.setTimeout(checkInitial, 60);

    return () => {
      ro.disconnect();
      clearTimeout(resizeTimer);
      clearTimeout(initTimer);
      cancelAnimationFrame(rafId);
    };
  }, [updateSize]);
  // Initial navigation only if an explicit initial URL was passed and only once
  const initialNavDoneRef = useRef(false);
  useEffect(() => {
    if (initialNavDoneRef.current) return;
    initialNavDoneRef.current = true;
    if (parsed.tabId || !parsed.initialUrl || parsed.initialUrl === "about:blank" || parsed.initialUrl === "https://www.google.com") {
      return;
    }
    const targetUrl = parsed.initialUrl;
    setIsNavigating(true);
    const c = containerRef.current;
    const w = c && c.clientWidth > 0 ? c.clientWidth : (typeof window !== "undefined" ? window.innerWidth : 1280);
    const h = c && c.clientHeight > 0 ? c.clientHeight : (typeof window !== "undefined" ? window.innerHeight : 800);
    const dpr = typeof window !== "undefined" ? Math.min(Math.max(window.devicePixelRatio || 1, 2), 3) : 2;
    void rpc.call("navigate", {
      url: targetUrl,
      width: Math.floor(w / 2) * 2,
      height: Math.floor(h / 2) * 2,
      deviceScaleFactor: dpr,
      tabId,
      threadId,
    }).finally(() => {
      setIsNavigating(false);
    });
  }, [parsed.initialUrl, rpc, tabId, threadId]);

  // Open a new tab locked to this thread
  const handleOpenNewTab = useCallback(
    (targetUrl?: string) => {
      const newTabId = `${threadId}:tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      openThreadPanel({
        actionId: "ai-browser",
        title: "AI Browser",
        params: {
          tabId: newTabId,
          threadId,
          initialUrl: targetUrl || "https://www.google.com",
        },
      });
    },
    [openThreadPanel, threadId]
  );

  // Connect to screencast SSE stream for this tabId and threadId
  useEffect(() => {
    let es: EventSource | null = null;
    let active = true;

    async function initStream() {
      try {
        const c = containerRef.current;
        const w = c && c.clientWidth > 0 ? c.clientWidth : (typeof window !== "undefined" ? window.innerWidth : 1280);
        const h = c && c.clientHeight > 0 ? c.clientHeight : (typeof window !== "undefined" ? window.innerHeight : 800);
        const dpr = typeof window !== "undefined" ? Math.min(Math.max(window.devicePixelRatio || 1, 2), 3) : 2;
        const targetUrl = parsed.initialUrl && parsed.initialUrl !== "about:blank" ? parsed.initialUrl : "https://www.google.com";
        const { streamUrl, framePull } = await rpc.call("getStreamUrl", {
          tabId,
          threadId,
          url: targetUrl,
          width: Math.floor(w / 2) * 2,
          height: Math.floor(h / 2) * 2,
          deviceScaleFactor: dpr,
        });
        if (!active) return;
        if (framePull) {
          setConnected(true);
          const pull = async () => {
            if (!active) return;
            try {
              const frame = await rpc.call("getFrame", {
                tabId, threadId, url: targetUrl,
                width: Math.floor(w / 2) * 2,
                height: Math.floor(h / 2) * 2,
                deviceScaleFactor: dpr,
              });
              if (!active) return;
              if (frame.data) {
                const img = new Image();
                img.onload = () => {
                  if (!active) return;
                  lastImageRef.current = img;
                  drawFrame(img);
                  setIsNavigating(false);
                };
                img.src = `data:image/jpeg;base64,${frame.data}`;
              }
              if (frame.url) {
                setUrl(frame.url);
                setInputUrl(frame.url);
              }
              if (frame.title) setTitle(frame.title);
            } catch {
              if (active) {
                setConnected(false);
                setBoxStopped(true);
              }
            }
          };
          void pull();
          const timer = window.setInterval(() => void pull(), 350);
          // EventSource cleanup closes this timer through the outer cleanup.
          (es as unknown as { close(): void } | null) = { close: () => window.clearInterval(timer) };
          return;
        }
        es = new EventSource(streamUrl);

        es.onopen = () => {
          if (active) {
            setConnected(true);
          }
        };
        es.onerror = () => {
          if (active) setConnected(false);
        };
        // EventSource otherwise reconnects after EOF and recreates an expired tab.
        es.addEventListener("closed", () => {
          es?.close();
          if (active) setConnected(false);
        });

        es.addEventListener("meta", (e: MessageEvent) => {
          if (!active) return;
          try {
            const data = JSON.parse(e.data);
            if (data.url) {
              setUrl(data.url);
              setInputUrl(data.url);
            }
            if (data.title) {
              setTitle(data.title);
            }
            if (typeof data.isMobile === "boolean") {
              setMobileMode(data.isMobile);
            }
            setIsNavigating(false);
          } catch {}
        });

        // Automatically open new sidepane tab when a website opens a popup / window
        es.addEventListener("new-tab", (e: MessageEvent) => {
          if (!active) return;
          try {
            const data = JSON.parse(e.data);
            if (data?.tabId) {
              openThreadPanel({
                actionId: "ai-browser",
                title: data.title || "AI Browser",
                params: {
                  tabId: data.tabId,
                  threadId: data.threadId || threadId,
                },
              });
            }
          } catch {}
        });

        es.addEventListener("frame", (e: MessageEvent) => {
          if (!active) return;
          try {
            const { data } = JSON.parse(e.data);
            if (!data) return;

            const img = new Image();
            img.onload = () => {
              if (!active) return;
              lastImageRef.current = img;
              drawFrame(img);
              setIsNavigating(false);
            };
            img.src = `data:image/jpeg;base64,${data}`;
          } catch {}
        });
      } catch {
        if (active) setConnected(false);
      }
    }

    void initStream();

    return () => {
      active = false;
      if (es) es.close();
    };
  }, [rpc, tabId, threadId, openThreadPanel, updateSize]);

  // Coordinate mapping from element pixels to browser viewport
  const getBrowserCoords = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
      const scaleX = viewportSize.width / rect.width;
      const scaleY = viewportSize.height / rect.height;
      return {
        x: Math.max(0, Math.min(viewportSize.width, (clientX - rect.left) * scaleX)),
        y: Math.max(0, Math.min(viewportSize.height, (clientY - rect.top) * scaleY)),
      };
    },
    [viewportSize.width, viewportSize.height]
  );

  const handleMouseDown = useCallback(
    (e: MouseEvent<HTMLCanvasElement>) => {
      canvasRef.current?.focus();
      hiddenInputRef.current?.focus();
      const { x, y } = getBrowserCoords(e.clientX, e.clientY);
      const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
      void rpc.call("mouse", {
        type: "mousePressed",
        x,
        y,
        button,
        clickCount: 1,
        tabId,
        threadId,
      });
    },
    [getBrowserCoords, rpc, tabId, threadId]
  );

  const handleMouseUp = useCallback(
    (e: MouseEvent<HTMLCanvasElement>) => {
      const { x, y } = getBrowserCoords(e.clientX, e.clientY);
      const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
      void rpc.call("mouse", {
        type: "mouseReleased",
        x,
        y,
        button,
        tabId,
        threadId,
      });
    },
    [getBrowserCoords, rpc, tabId, threadId]
  );

  const handleWheel = useCallback(
    (e: WheelEvent<HTMLCanvasElement>) => {
      e.preventDefault();
      const { x, y } = getBrowserCoords(e.clientX, e.clientY);
      const acc = wheelAccumulatorRef.current;
      acc.x = x;
      acc.y = y;
      acc.deltaX += e.deltaX;
      acc.deltaY += e.deltaY;

      clearTimeout(acc.timer);
      acc.timer = window.setTimeout(() => {
        const dx = acc.deltaX;
        const dy = acc.deltaY;
        const wx = acc.x;
        const wy = acc.y;
        acc.deltaX = 0;
        acc.deltaY = 0;
        acc.timer = undefined;

        void rpc.call("mouse", {
          type: "mouseWheel",
          x: wx,
          y: wy,
          deltaX: dx,
          deltaY: dy,
          tabId,
          threadId,
        });
      }, 16);
    },
    [getBrowserCoords, rpc, tabId, threadId]
  );

  // Touch handlers for direct mobile interaction
  const handleTouchStart = useCallback(
    (e: TouchEvent<HTMLCanvasElement>) => {
      if (e.touches.length === 0) return;
      canvasRef.current?.focus();
      hiddenInputRef.current?.focus();
      const touch = e.touches[0];
      const { x, y } = getBrowserCoords(touch.clientX, touch.clientY);
      touchStartRef.current = { x, y, time: Date.now() };

      void rpc.call("mouse", {
        type: "mousePressed",
        x,
        y,
        button: "left",
        clickCount: 1,
        tabId,
        threadId,
      });
    },
    [getBrowserCoords, rpc, tabId, threadId]
  );

  const handleTouchMove = useCallback(
    (e: TouchEvent<HTMLCanvasElement>) => {
      if (e.touches.length === 0) return;
      const touch = e.touches[0];
      const { x, y } = getBrowserCoords(touch.clientX, touch.clientY);

      if (touchStartRef.current) {
        const dy = touchStartRef.current.y - y;
        const dx = touchStartRef.current.x - x;
        void rpc.call("mouse", {
          type: "mouseWheel",
          x,
          y,
          deltaX: dx,
          deltaY: dy,
          tabId,
          threadId,
        });
        touchStartRef.current = { x, y, time: Date.now() };
      }
    },
    [getBrowserCoords, rpc, tabId, threadId]
  );

  const handleTouchEnd = useCallback(
    (e: TouchEvent<HTMLCanvasElement>) => {
      if (!touchStartRef.current) return;
      const { x, y } = touchStartRef.current;
      void rpc.call("mouse", {
        type: "mouseReleased",
        x,
        y,
        button: "left",
        tabId,
        threadId,
      });
      touchStartRef.current = null;
    },
    [rpc, tabId, threadId]
  );

  // Unified keyboard and shortcut listener
  useEffect(() => {
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      // Do not intercept if user is typing in the address bar or another UI input
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        if (target !== hiddenInputRef.current) {
          return;
        }
      }

      const container = containerRef.current;
      if (!container) return;
      const isInside = container.contains(target) || target === hiddenInputRef.current || target === canvasRef.current || target === document.body;
      if (!isInside) return;

      // Modifiers bitfield: Alt=1, Ctrl=2, Meta=4, Shift=8
      // In Linux Chrome, both Cmd (Mac/iPad) and Ctrl map to Ctrl (2)
      let modifiers = 0;
      if (e.altKey) modifiers |= 1;
      if (e.ctrlKey || e.metaKey) modifiers |= 2;
      if (e.shiftKey) modifiers |= 8;

      const isCmdOrCtrl = Boolean(e.ctrlKey || e.metaKey);

      // Handle shortcuts (Cmd+A, Cmd+C, Cmd+V, Cmd+Z, Cmd+X, etc.)
      if (isCmdOrCtrl && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (["a", "c", "x", "z", "y"].includes(lower)) {
          e.preventDefault();
        }
      } else if (["Backspace", "Tab", "Enter", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
        e.preventDefault();
      }

      const params: {
        type: string;
        key?: string;
        code?: string;
        text?: string;
        windowsVirtualKeyCode?: number;
        modifiers?: number;
        tabId: string;
        threadId: string;
      } = {
        type: "keyDown",
        key: e.key,
        code: e.code,
        windowsVirtualKeyCode: e.keyCode || e.which,
        modifiers,
        tabId,
        threadId,
      };

      // Only attach text for regular single-character typing without Ctrl/Cmd
      if (e.key.length === 1 && !isCmdOrCtrl && !e.altKey) {
        params.text = e.key;
      }

      void rpc.call("keyboard", params);
    };

    const handleKeyUp = (e: globalThis.KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        if (target !== hiddenInputRef.current) {
          return;
        }
      }

      const container = containerRef.current;
      if (!container) return;
      const isInside = container.contains(target) || target === hiddenInputRef.current || target === canvasRef.current || target === document.body;
      if (!isInside) return;

      let modifiers = 0;
      if (e.altKey) modifiers |= 1;
      if (e.ctrlKey || e.metaKey) modifiers |= 2;
      if (e.shiftKey) modifiers |= 8;

      void rpc.call("keyboard", {
        type: "keyUp",
        key: e.key,
        code: e.code,
        windowsVirtualKeyCode: e.keyCode || e.which,
        modifiers,
        tabId,
        threadId,
      });
    };

    const handlePaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA") && target !== hiddenInputRef.current) {
        return;
      }
      const container = containerRef.current;
      if (!container) return;
      const isInside = container.contains(target) || target === hiddenInputRef.current || target === canvasRef.current || target === document.body;
      if (!isInside) return;

      const text = e.clipboardData?.getData("text/plain");
      if (text) {
        e.preventDefault();
        void rpc.call("insertText", { text, tabId, threadId });
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("paste", handlePaste);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("paste", handlePaste);
    };
  }, [rpc, tabId, threadId]);
  const handleSubmitUrl = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      let target = inputUrl.trim();
      if (!target) return;
      if (!/^https?:\/\//i.test(target)) {
        target = `https://${target}`;
      }
      setIsNavigating(true);
      try {
        await rpc.call("navigate", { url: target, tabId, threadId });
      } finally {
        setIsNavigating(false);
      }
    },
    [inputUrl, rpc, tabId, threadId]
  );

  const handleHistory = useCallback(
    async (action: "back" | "forward" | "reload") => {
      setIsNavigating(true);
      try {
        await rpc.call("history", { action, tabId, threadId });
      } finally {
        setTimeout(() => setIsNavigating(false), 500);
      }
    },
    [rpc, tabId, threadId]
  );


  return (
    <div className="flex h-full w-full flex-col bg-neutral-950 text-neutral-200">
      {/* Browser Chrome Header */}
      <div className="flex items-center gap-1.5 border-b border-neutral-800 bg-neutral-900/90 px-2 py-1.5 backdrop-blur">
        {/* Navigation buttons */}
        <button
          type="button"
          onClick={() => handleHistory("back")}
          title="Back"
          className="rounded p-1 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100 active:scale-95"
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => handleHistory("forward")}
          title="Forward"
          className="rounded p-1 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100 active:scale-95"
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => handleHistory("reload")}
          title="Reload"
          className={`rounded p-1 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100 active:scale-95 ${
            isNavigating ? "animate-spin text-blue-400" : ""
          }`}
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
            />
          </svg>
        </button>

        {/* New Tab Button */}
        <button
          type="button"
          onClick={() => handleOpenNewTab()}
          title="Open new browser tab in this thread"
          className="flex items-center gap-1 rounded bg-neutral-800/90 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-700 hover:text-neutral-100 active:scale-95 border border-neutral-700/60"
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
          </svg>
          <span className="font-medium hidden sm:inline">New Tab</span>
        </button>

        {/* Address bar */}
        <form onSubmit={handleSubmitUrl} className="flex-1">
          <div className="flex items-center rounded-md border border-neutral-700 bg-neutral-950/80 px-2 py-1 text-xs focus-within:border-blue-500 focus-within:ring-1 focus-within:ring-blue-500">
            <span className="mr-1.5 text-neutral-500">
              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                />
              </svg>
            </span>
            <input
              type="text"
              value={inputUrl}
              onChange={(e) => setInputUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && e.altKey) {
                  e.preventDefault();
                  let target = inputUrl.trim();
                  if (!target) return;
                  if (!/^https?:\/\//i.test(target)) target = `https://${target}`;
                  handleOpenNewTab(target);
                }
              }}
              placeholder="Search or enter web address (Alt+Enter for new tab)"
              className="w-full bg-transparent text-neutral-100 outline-none placeholder:text-neutral-500 text-xs"
            />
            {inputUrl.trim() && (
              <button
                type="button"
                onClick={() => {
                  let target = inputUrl.trim();
                  if (!target) return;
                  if (!/^https?:\/\//i.test(target)) target = `https://${target}`;
                  handleOpenNewTab(target);
                }}
                title="Open this address in a new tab"
                className="ml-1 rounded p-0.5 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100"
              >
                <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                </svg>
              </button>
            )}
          </div>
        </form>


        {/* Remote Status indicator */}
        <div className="flex items-center gap-1.5 px-1" title={connected ? `Remote: ${tabId}` : "Connecting..."}>
          <span
            className={`inline-block h-2 w-2 rounded-full ${
              connected ? "bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)]" : "bg-amber-500 animate-pulse"
            }`}
          />
          <span className="text-[10px] font-medium text-neutral-400">
            {connected ? "remote" : "offline"}
          </span>
        </div>
      </div>

      {/* Main Viewport Container */}
      <div
        ref={containerRef}
        className="relative flex flex-1 select-none overflow-hidden bg-neutral-950"
      >
        <canvas
          ref={canvasRef}
          tabIndex={0}
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
          onWheel={handleWheel}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onContextMenu={(e) => e.preventDefault()}
          className="cursor-default outline-none block w-full h-full"
          style={{
            width: "100%",
            height: "100%",
            display: "block",
            objectFit: "contain",
          }}
        />
        {/* Hidden input to trigger virtual keyboard on touch devices (iPad/Android) */}
        <input
          ref={hiddenInputRef}
          type="text"
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          aria-hidden="true"
          style={{
            position: "absolute",
            left: "-9999px",
            top: "-9999px",
            width: "1px",
            height: "1px",
            opacity: 0,
            pointerEvents: "none",
          }}
          onChange={(e) => {
            e.target.value = "";
          }}
        />

        {!connected && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-neutral-950/80 p-4 text-center backdrop-blur-sm">
            {boxStopped ? (
              <>
                <p className="text-sm font-medium text-neutral-200">This browser stopped with its box</p>
                <p className="mt-2 text-xs text-neutral-400">Wake the box by sending a message to this thread.</p>
              </>
            ) : (
              <>
                <div className="h-6 w-6 animate-spin rounded-full border-2 border-neutral-600 border-t-blue-500" />
                <p className="mt-3 text-xs text-neutral-400">Connecting to browser screencast...</p>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.threadPanelAction({
    id: "ai-browser",
    title: "AI Browser",
    icon: "Globe",
    layout: "flush",
    run: ({ threadId, openPanel }) => {
      // Every opening of AI Browser from the thread panel launcher creates a new thread-locked instance
      const tabId = `${threadId}:tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      openPanel({
        title: "AI Browser",
        params: { tabId, threadId, initialUrl: "https://www.google.com" },
      });
    },
    component: AiBrowserPanel,
  });
});
