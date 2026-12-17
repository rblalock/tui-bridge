import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { buildMediaUrl } from "../lib/api.ts";
import { extractLocalMediaPaths, isVideoPath } from "../lib/format.ts";

interface Props {
  text: string;
  onOpenLightbox?: (src: string, alt: string) => void;
}

export function MarkdownProse({ text, onOpenLightbox }: Props) {
  const localMedia = extractLocalMediaPaths(text);

  return (
    <div>
      <div className="tb-prose">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            a({ href, children }) {
              const safeHref = href || "";
              const isExternal = /^https?:\/\//i.test(safeHref) || safeHref.startsWith("t3code://");
              if (isExternal) {
                return (
                  <a
                    href={safeHref}
                    target={safeHref.startsWith("t3code://") ? undefined : "_blank"}
                    rel="noreferrer"
                  >
                    {children}
                  </a>
                );
              }
              return <code className="mono">{children}</code>;
            },
            img({ src, alt }) {
              if (!src) return null;
              const resolved = buildMediaUrl(src);
              const label = alt || src.split("/").pop() || "Image";
              return (
                <button
                  type="button"
                  onClick={() => onOpenLightbox?.(resolved, label)}
                  className="my-2 block overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--code-bg)] text-left hover:border-[var(--border-strong)]"
                >
                  <img
                    src={resolved}
                    alt={label}
                    loading="lazy"
                    className="block max-h-72 w-auto max-w-full object-contain"
                  />
                </button>
              );
            },
          }}
        >
          {text}
        </ReactMarkdown>
      </div>

      {localMedia.length > 0 && (
        <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {localMedia.slice(0, 4).map((mediaPath) => {
            const src = buildMediaUrl(mediaPath);
            const name = mediaPath.split("/").pop() || mediaPath;
            if (isVideoPath(mediaPath)) {
              return (
                <div
                  key={mediaPath}
                  className="overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--code-bg)]"
                >
                  <video src={src} controls preload="metadata" className="block max-h-60 w-full" />
                  <div className="mono truncate px-2.5 py-1.5 text-[11px] text-[var(--fg-muted)]">{name}</div>
                </div>
              );
            }
            return (
              <button
                key={mediaPath}
                type="button"
                onClick={() => onOpenLightbox?.(src, name)}
                className="group overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--code-bg)] text-left transition hover:border-[var(--border-strong)]"
              >
                <img
                  src={src}
                  alt={name}
                  loading="lazy"
                  className="block aspect-video w-full object-cover"
                />
                <div className="mono truncate px-2.5 py-1.5 text-[11px] text-[var(--fg-muted)] group-hover:text-[var(--fg)]">
                  {name}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
