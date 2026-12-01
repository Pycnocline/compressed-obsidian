import { Modal, setIcon, type App } from "obsidian";
import { tr } from "./settings";

/** A non-editing image viewer. Pan/pinch is confined to the image surface. */
export class ImageZoomModal extends Modal {
  constructor(app: App, private readonly source: string, private readonly remark: string) { super(app); }
  private dispose: (() => void) | undefined;

  onOpen(): void {
    this.modalEl.classList.add("compressed-image-viewer-modal");
    this.setTitle(this.remark || tr("Image preview", "图片预览"));
    const controls = this.contentEl.createDiv("compressed-image-viewer-controls");
    const stage = this.contentEl.createDiv("compressed-image-viewer-stage");
    const picture = stage.createEl("img", { attr: { src: this.source, alt: this.remark, draggable: "false" } });
    const status = controls.createSpan("compressed-image-viewer-scale");
    let scale = 1, x = 0, y = 0, fittedWidth = 0, fittedHeight = 0;
    const pointers = new Map<number, { x: number; y: number }>();
    const paint = () => {
      const maxX = Math.max(0, (fittedWidth * scale - stage.clientWidth) / 2);
      const maxY = Math.max(0, (fittedHeight * scale - stage.clientHeight) / 2);
      x = Math.max(-maxX, Math.min(maxX, x));
      y = Math.max(-maxY, Math.min(maxY, y));
      picture.style.width = fittedWidth + "px";
      picture.style.height = fittedHeight + "px";
      picture.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
      status.textContent = Math.round(scale * 100) + "%";
    };
    const fit = () => {
      if (!picture.naturalWidth || !picture.naturalHeight) return;
      const factor = Math.min(stage.clientWidth / picture.naturalWidth, stage.clientHeight / picture.naturalHeight, 1);
      fittedWidth = picture.naturalWidth * factor;
      fittedHeight = picture.naturalHeight * factor;
      paint();
    };
    const zoom = (next: number, point?: { x: number; y: number }) => {
      const value = Math.max(1, Math.min(8, next));
      if (point && scale) {
        const r = stage.getBoundingClientRect();
        const px = point.x - r.left - r.width / 2;
        const py = point.y - r.top - r.height / 2;
        x = px - (px - x) * value / scale;
        y = py - (py - y) * value / scale;
      }
      scale = value; paint();
    };
    const button = (icon: string, label: string, action: () => void) => {
      const b = controls.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label, title: label, type: "button" } });
      setIcon(b, icon); b.addEventListener("click", action); return b;
    };
    button("minus", tr("Zoom out","缩小"), () => zoom(scale / 1.25));
    button("plus", tr("Zoom in","放大"), () => zoom(scale * 1.25));
    button("maximize", tr("Fit image","适应窗口"), () => { scale = 1; x = y = 0; fit(); });
    button("x", tr("Close preview","关闭预览"), () => this.close());
    picture.addEventListener("load", fit);
    picture.addEventListener("error", () => { status.textContent = tr("Could not load image","图片加载失败"); });
    stage.addEventListener("wheel", event => { event.preventDefault(); zoom(scale * Math.exp(-event.deltaY * .002), event); }, { passive: false });
    stage.addEventListener("dblclick", event => { zoom(scale > 1 ? 1 : 2, event); });
    stage.addEventListener("pointerdown", event => {
      event.preventDefault();
      stage.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, {x:event.clientX,y:event.clientY});
    });
    stage.addEventListener("pointermove", event => {
      const previous = pointers.get(event.pointerId);
      if (!previous) return;
      const next = {x:event.clientX,y:event.clientY};
      if (pointers.size === 2) {
        const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)?.[1];
        if (other) {
          const oldDistance = Math.hypot(previous.x-other.x, previous.y-other.y);
          const newDistance = Math.hypot(next.x-other.x, next.y-other.y);
          if (oldDistance > 1) zoom(scale * newDistance / oldDistance, {x:(next.x+other.x)/2,y:(next.y+other.y)/2});
        }
      } else if (pointers.size === 1) {
        x += next.x-previous.x; y += next.y-previous.y; paint();
      }
      pointers.set(event.pointerId,next);
    });
    const release = (event: PointerEvent) => pointers.delete(event.pointerId);
    for (const type of ["pointerup","pointercancel","lostpointercapture"] as const) stage.addEventListener(type,release);
    const observer = new ResizeObserver(fit);
    observer.observe(stage);
    this.dispose = () => { observer.disconnect(); pointers.clear(); };
    if (picture.complete) fit();
  }

  onClose(): void { this.dispose?.(); this.dispose=undefined; this.contentEl.empty(); }
}
