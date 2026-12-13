import { FullscreenSurface } from "@workloom/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { mountFilmReview, type FilmReviewInput } from "../../../../../../packages/video-studio/src/film-review/player.mjs";

/** 只展示业务文案。签名地址、文件路径和临时下载票据只用于取件。 */
export function filmLabel(value: unknown, fallback = "未命名成片"): string {
  if (typeof value !== "string") return fallback;
  const text = value.trim();
  if (!text || /[\\/]|(?:data|blob|file):|(?:signature|token|ticket|sig|key)=/i.test(text)) return fallback;
  return text;
}

export function mediaEdition(provenance: Record<string, unknown>, version: number): string {
  const role = provenance.role;
  if (role !== "master" && role !== "variant") return `素材 v${version}`;
  const label = role === "master" ? "母版" : filmLabel(provenance.variantId, "变体");
  const revision = provenance.revision;
  return typeof revision === "number" && Number.isInteger(revision) && revision > 0 ? `${label} · v${revision}` : label;
}

interface Props extends Pick<FilmReviewInput, "src" | "title" | "edition" | "duration" | "sourceLabel" | "fps"> {
  /** 传入时直接打开独立验片界面，关闭即释放播放器。否则在交付包内嵌展示，可展开。 */
  onClose?: () => void;
}

export function FilmReview({ src, title, edition, duration, fps, sourceLabel, onClose }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    const parent = container.current;
    if (!parent) return;
    // 严格模式、换片和重试都建立独立宿主。轮询及其他界面状态变更不重启播放。
    const host = document.createElement("div");
    parent.append(host);
    let dispose: () => void;
    try {
      dispose = mountFilmReview(host, {
        src, title: filmLabel(title), edition, sourceLabel,
        fps: fps && fps > 0 && Number.isFinite(fps) ? fps : undefined,
        duration: duration && duration > 0 && Number.isFinite(duration) ? duration : undefined,
      });
      setFailed(false);
    } catch {
      host.remove();
      setFailed(true);
      return;
    }
    return () => {
      dispose();
      host.remove();
    };
  }, [src, title, edition, sourceLabel, duration, fps, attempt]);

  const surface = (
    <FullscreenSurface
      active={Boolean(onClose) || expanded}
      label="逐镜验片"
      enterLabel="全屏验片"
      exitLabel={onClose ? "关闭验片" : "退出全屏"}
      onActiveChange={(next) => {
        if (!next && onClose) onClose();
        else setExpanded(next);
      }}
    >
      <div ref={container} className="min-w-0" data-testid="film-review" />
      {failed ? (
        <div role="alert" className="p-4 text-sm text-ink2">
          暂时无法打开验片界面，请重试或刷新后重新选择成片。
          <button type="button" className="ml-2 rounded border border-line px-3 py-2 hover:text-holo active:opacity-75"
            onClick={() => setAttempt((value) => value + 1)}>重试</button>
        </div>
      ) : null}
    </FullscreenSurface>
  );
  return onClose ? createPortal(surface, document.body) : surface;
}
