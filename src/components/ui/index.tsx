"use client";
import * as React from "react";
import { isApiError, errorMessage, errorReferenceId } from "@/lib/api/client";

export function Button({
  variant = "default",
  size = "default",
  className = "",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "secondary" | "outline" | "ghost" | "destructive" | "accent";
  size?: "sm" | "default" | "lg" | "icon";
}) {
  const base = "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md font-semibold transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:opacity-50 disabled:pointer-events-none";
  const variants: Record<string, string> = {
    default: "bg-ink text-canvas hover:bg-ink/90",
    accent: "bg-accent text-canvas hover:bg-accent-dim shadow-glow",
    secondary: "bg-elevated text-ink border border-line hover:bg-surface",
    outline: "border border-line text-ink hover:bg-elevated",
    ghost: "text-ink hover:bg-elevated",
    destructive: "bg-red-600 text-white hover:bg-red-700",
  };
  const sizes: Record<string, string> = {
    sm: "h-8 px-3 text-xs",
    default: "h-10 px-4 text-sm",
    lg: "h-12 px-6 text-base",
    icon: "h-9 w-9",
  };
  return <button className={`${base} ${variants[variant]} ${sizes[size]} ${className}`} {...props} />;
}

export function Card({ className = "", title, action, children, ...props }: React.HTMLAttributes<HTMLDivElement> & { title?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className={`rounded-xl border border-line bg-surface shadow-panel ${className}`} {...props}>
      {(title || action) && (
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          {title && <h2 className="font-semibold text-ink">{title}</h2>}
          {action && <div>{action}</div>}
        </div>
      )}
      <div className={title || action ? "px-5 py-4" : ""}>{children}</div>
    </div>
  );
}

export function Badge({ className = "", variant = "default", ...props }: React.HTMLAttributes<HTMLSpanElement> & { variant?: "default" | "success" | "danger" | "warning" | "accent" }) {
  const variants: Record<string, string> = {
    default: "bg-elevated text-muted border-line",
    success: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30",
    danger: "bg-red-500/10 text-red-400 border-red-500/30",
    warning: "bg-amber-500/10 text-amber-400 border-amber-500/30",
    accent: "bg-accent/10 text-accent border-accent/30",
  };
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${variants[variant] ?? variants.default} ${className}`} {...props} />
  );
}

export function Input({ className = "", ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={`h-10 w-full rounded-md border border-line bg-elevated px-3 text-sm text-ink placeholder:text-muted/50 outline-none focus:border-accent/50 focus:ring-2 focus:ring-accent/20 ${className}`}
      {...props}
    />
  );
}

export function Textarea({ className = "", ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={`w-full rounded-md border border-line bg-elevated p-3 text-sm text-ink placeholder:text-muted/50 outline-none focus:border-accent/50 focus:ring-2 focus:ring-accent/20 ${className}`}
      {...props}
    />
  );
}

export function Select({ className = "", children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={`h-10 w-full rounded-md border border-line bg-elevated px-3 text-sm text-ink outline-none focus:border-accent/50 ${className}`}
      {...props}
    >
      {children}
    </select>
  );
}

export function Label({ className = "", ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return <label className={`text-xs font-semibold uppercase tracking-wide text-muted ${className}`} {...props} />;
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`animate-pulse rounded-md bg-elevated ${className}`} />;
}

export function EmptyState({ title, description, action }: { title: string; description?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-line bg-surface px-6 py-16 text-center">
      <div className="mb-3 h-10 w-10 rounded-full bg-elevated" />
      <h3 className="text-lg font-semibold text-ink">{title}</h3>
      {description && <p className="mt-1 max-w-md text-sm text-muted">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function StatCard({ label, value, hint, icon }: { label: string; value: string | number; hint?: string; icon?: React.ReactNode }) {
  return (
    <Card className="p-5 flex items-center gap-4">
      {icon && <div className="flex h-11 w-11 items-center justify-center rounded-lg bg-accent/10 text-accent">{icon}</div>}
      <div>
        <p className="text-xs uppercase tracking-wide text-muted">{label}</p>
        <p className="mt-1 text-2xl font-bold text-ink">{value}</p>
        {hint && <p className="mt-0.5 text-xs text-muted">{hint}</p>}
      </div>
    </Card>
  );
}

// ─── Errors & notifications ──────────────────────────────────────────────────

export type AlertVariant = "error" | "success" | "warning" | "info";

const ALERT_STYLES: Record<AlertVariant, { box: string; title: string; icon: string }> = {
  error: { box: "border-red-500/40 bg-red-500/10 text-red-200", title: "text-red-300", icon: "!" },
  success: { box: "border-emerald-500/40 bg-emerald-500/10 text-emerald-200", title: "text-emerald-300", icon: "✓" },
  warning: { box: "border-amber-500/40 bg-amber-500/10 text-amber-200", title: "text-amber-300", icon: "!" },
  info: { box: "border-line bg-elevated text-ink", title: "text-ink", icon: "i" },
};

/**
 * Inline status box. Errors are announced to assistive technology (`role="alert"`).
 * The reference ID is shown for unexpected failures so it can be quoted to support.
 */
export function Alert({
  variant = "error",
  title,
  children,
  action,
  referenceId,
  fields,
  onRetry,
  onDismiss,
  className = "",
}: {
  variant?: AlertVariant;
  title?: React.ReactNode;
  children?: React.ReactNode;
  action?: React.ReactNode;
  referenceId?: string | null;
  fields?: Array<{ field: string; message: string }>;
  onRetry?: () => void;
  onDismiss?: () => void;
  className?: string;
}) {
  const style = ALERT_STYLES[variant];
  return (
    <div role={variant === "error" ? "alert" : "status"} className={`rounded-lg border px-4 py-3 text-sm ${style.box} ${className}`}>
      <div className="flex items-start gap-3">
        <span aria-hidden className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-current text-xs font-bold ${style.title}`}>
          {style.icon}
        </span>
        <div className="min-w-0 flex-1">
          {title && <p className={`font-semibold ${style.title}`}>{title}</p>}
          {children && <div className={title ? "mt-1" : ""}>{children}</div>}
          {fields && fields.length > 0 && (
            <ul className="mt-2 list-disc space-y-0.5 pl-4 text-xs">
              {fields.map((f) => (
                <li key={f.field}>
                  <span className="font-medium">{f.field}</span>: {f.message}
                </li>
              ))}
            </ul>
          )}
          {action && <p className="mt-1 opacity-90">{action}</p>}
          {referenceId && (
            <p className="mt-2 select-all font-mono text-[11px] opacity-70">
              Reference ID: {referenceId}
            </p>
          )}
          {(onRetry || onDismiss) && (
            <div className="mt-2 flex gap-3">
              {onRetry && (
                <button type="button" onClick={onRetry} className="text-xs font-semibold underline underline-offset-2 hover:opacity-80">
                  Try again
                </button>
              )}
              {onDismiss && (
                <button type="button" onClick={onDismiss} className="text-xs underline underline-offset-2 opacity-80 hover:opacity-100">
                  Dismiss
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Renders any thrown value as an Alert, using the API error contract when available. */
export function ErrorAlert({ error, onRetry, onDismiss, className }: { error: unknown; onRetry?: () => void; onDismiss?: () => void; className?: string }) {
  if (!error) return null;
  const apiErr = isApiError(error) ? error : null;
  if (apiErr) {
    const fields = apiErr.details?.fields;
    return (
      <Alert
        variant="error"
        title={apiErr.title}
        action={apiErr.action}
        referenceId={errorReferenceId(apiErr)}
        fields={fields && fields.length > 0 && fields.length <= 6 ? fields : undefined}
        onRetry={apiErr.retryable ? onRetry : undefined}
        onDismiss={onDismiss}
        className={className}
      >
        {apiErr.message}
      </Alert>
    );
  }
  return (
    <Alert variant="error" title="Something went wrong" onRetry={onRetry} onDismiss={onDismiss} className={className}>
      {errorMessage(error)}
    </Alert>
  );
}

/** Message for a single form field, when the server reported one for it. */
export function FieldError({ error, field }: { error: unknown; field: string }) {
  if (!isApiError(error)) return null;
  const message = error.fieldErrors[field];
  return message ? <p className="mt-1 text-xs text-red-400">{message}</p> : null;
}

export interface Toast {
  id: string;
  title?: string;
  description?: string;
  variant?: AlertVariant;
  referenceId?: string | null;
}

interface ToastContextValue {
  push: (toast: Omit<Toast, "id">) => string;
  dismiss: (id: string) => void;
  /** Convenience: show any thrown value as an error toast. */
  error: (err: unknown, title?: string) => string;
  success: (description: string, title?: string) => string;
}

const ToastContext = React.createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<Toast[]>([]);
  const timers = React.useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const dismiss = React.useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const push = React.useCallback((toast: Omit<Toast, "id">) => {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    setToasts((prev) => [...prev.slice(-4), { ...toast, id }]);
    const duration = toast.variant === "error" ? 9000 : 5000;
    timers.current.set(id, setTimeout(() => dismiss(id), duration));
    return id;
  }, [dismiss]);

  React.useEffect(() => {
    const map = timers.current;
    return () => { for (const timer of map.values()) clearTimeout(timer); map.clear(); };
  }, []);

  const value = React.useMemo<ToastContextValue>(() => ({
    push,
    dismiss,
    error: (err, title) => {
      const apiErr = isApiError(err) ? err : null;
      return push({
        variant: "error",
        title: title ?? apiErr?.title ?? "Something went wrong",
        description: errorMessage(err),
        referenceId: errorReferenceId(err),
      });
    },
    success: (description, title) => push({ variant: "success", title, description }),
  }), [push, dismiss]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-center gap-2 p-4 sm:items-end">
        {toasts.map((t) => {
          const style = ALERT_STYLES[t.variant ?? "info"];
          return (
            <div
              key={t.id}
              role={t.variant === "error" ? "alert" : "status"}
              className={`pointer-events-auto w-full max-w-sm rounded-lg border px-4 py-3 text-sm shadow-panel ${style.box}`}
            >
              <div className="flex items-start gap-3">
                <span aria-hidden className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-current text-xs font-bold ${style.title}`}>
                  {style.icon}
                </span>
                <div className="min-w-0 flex-1">
                  {t.title && <p className={`font-semibold ${style.title}`}>{t.title}</p>}
                  {t.description && <p className={t.title ? "mt-0.5" : ""}>{t.description}</p>}
                  {t.referenceId && <p className="mt-1 select-all font-mono text-[11px] opacity-70">Reference ID: {t.referenceId}</p>}
                </div>
                <button type="button" onClick={() => dismiss(t.id)} aria-label="Dismiss notification" className="shrink-0 text-xs opacity-70 hover:opacity-100">
                  ✕
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

/** Access the toast queue. Must be used inside <ToastProvider>. */
export function useToast(): ToastContextValue {
  const ctx = React.useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used inside a ToastProvider");
  return ctx;
}
