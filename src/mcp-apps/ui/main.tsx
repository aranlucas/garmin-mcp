/** @jsxImportSource react */
import type { App, AppEventMap, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import {
  StrictMode,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type SetStateAction,
  type JSX,
} from "react";
import { createRoot } from "react-dom/client";
import { isAppView, type AppView } from "../views";
import { ActivityView } from "./activity-panel";
import { DayView } from "./day-view";
import { HostProvider, type ToolSession, type ViewProps } from "./host";
import { WorkoutView } from "./workout-view";
import "./theme.css";

const views: Record<AppView, (props: ViewProps) => JSX.Element> = {
  day: DayView,
  activity: ActivityView,
  workout: WorkoutView,
};

// The Worker serves one bundle per ui:// resource with its view preselected.
const preselected = document.documentElement.dataset.view;
const view: AppView = isAppView(preselected) ? preselected : "day";

function insets(context: McpUiHostContext): CSSProperties | undefined {
  const area = context.safeAreaInsets;

  return area
    ? {
        paddingTop: area.top,
        paddingRight: area.right,
        paddingBottom: area.bottom,
        paddingLeft: area.left,
      }
    : undefined;
}

function listenToHost(
  created: App,
  setTool: Dispatch<SetStateAction<ToolSession>>,
  setContext: Dispatch<SetStateAction<McpUiHostContext>>,
) {
  const onInput = ({ arguments: args }: AppEventMap["toolinput"]) =>
    setTool((previous) => ({ ...previous, input: args ?? {} }));

  const onResult = (result: AppEventMap["toolresult"]) =>
    setTool((previous) => ({ ...previous, result }));

  const onCancel = () => setTool((previous) => ({ ...previous, cancelled: true }));

  const onContext = (changed: AppEventMap["hostcontextchanged"]) =>
    setContext((previous) => ({ ...previous, ...changed }));

  created.addEventListener("toolinput", onInput);
  created.addEventListener("toolresult", onResult);
  created.addEventListener("toolcancelled", onCancel);
  created.addEventListener("hostcontextchanged", onContext);

  return () => {
    created.removeEventListener("toolinput", onInput);
    created.removeEventListener("toolresult", onResult);
    created.removeEventListener("toolcancelled", onCancel);
    created.removeEventListener("hostcontextchanged", onContext);
  };
}

function GarminApp() {
  const [tool, setTool] = useState<ToolSession>({ input: {}, cancelled: false });
  const [context, setContext] = useState<McpUiHostContext>({});

  // Register before the handshake so the host’s first tool result cannot be missed.
  const unsubscribe = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => unsubscribe.current?.(), []);

  const { app, isConnected, error } = useApp({
    appInfo: { name: "Garmin MCP", version: "1.0.0" },
    capabilities: {},
    onAppCreated(created) {
      unsubscribe.current = listenToHost(created, setTool, setContext);
    },
  });

  useHostStyles(app, app?.getHostContext());

  useEffect(() => {
    if (app && isConnected) {
      setContext((changes) => ({ ...app.getHostContext(), ...changes }));
    }
  }, [app, isConnected]);

  const View = views[view];

  return (
    <HostProvider value={{ app, connected: isConnected && !error, context }}>
      <main className="app" style={insets(context)}>
        {error ? (
          <p role="alert">Open Garmin MCP in an MCP Apps host to view this result.</p>
        ) : tool.cancelled && !tool.result ? (
          <p className="muted">The Garmin request was cancelled.</p>
        ) : (
          <View tool={tool} />
        )}
      </main>
    </HostProvider>
  );
}

const root = document.querySelector("#root");

if (!root) {
  throw new Error("Missing MCP Apps root.");
}

createRoot(root).render(
  <StrictMode>
    <GarminApp />
  </StrictMode>,
);
