import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { EditorIcon } from "./editor-icons";

export interface Choice { value: string; label: string }

/** The portal follows the actual trigger, not the editor's position in the page.
 * No focus trap: opening a formatting menu must not dismiss a phone keyboard.
 */
export function EditorChoice({ label, value, items, onChange, disabled = false, className = "" }: {
  label: string; value: string; items: Choice[]; onChange: (value: string) => void;
  disabled?: boolean; className?: string;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<CSSProperties>({});
  const [index, setIndex] = useState(0);
  const doc = anchor.current?.ownerDocument;
  const choose = (next: string) => {
    setOpen(false);
    onChange(next);
  };
  useLayoutEffect(() => {
    if (!open || !doc || !anchor.current) return;
    const win = doc.defaultView!;
    const vv = win.visualViewport;
    const position = () => {
      const r = anchor.current!.getBoundingClientRect();
      const app = doc.querySelector(".app-container")?.getBoundingClientRect();
      const leftEdge = Math.max(0, vv?.offsetLeft ?? 0) + 6;
      const rightEdge = Math.min(win.innerWidth, vv ? vv.offsetLeft + vv.width : win.innerWidth, app?.right ?? win.innerWidth) - 6;
      const topEdge = Math.max(vv?.offsetTop ?? 0, app?.top ?? 0) + 6;
      const bottomEdge = Math.min(win.innerHeight, vv ? vv.offsetTop + vv.height : win.innerHeight, app?.bottom ?? win.innerHeight) - 6;
      const width = Math.min(Math.max(160, r.width), Math.max(1, rightEdge - leftEdge));
      const desired = items.length * 42 + 12;
      const above = Math.max(0, r.top - topEdge - 6);
      const below = Math.max(0, bottomEdge - r.bottom - 6);
      const useAbove = below < desired && above > below;
      const maxHeight = Math.min(desired, useAbove ? above : below);
      setStyle({
        left: Math.max(leftEdge, Math.min(r.left, rightEdge - width)), width,
        maxHeight: Math.max(1, maxHeight),
        ...(useAbove ? { bottom: win.innerHeight - r.top + 6 } : { top: r.bottom + 6 }),
      });
    };
    position();
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!anchor.current?.contains(target) && !popup.current?.contains(target)) setOpen(false);
    };
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    doc.addEventListener("pointerdown", outside, true);
    doc.addEventListener("keydown", escape, true);
    doc.addEventListener("scroll", position, true);
    win.addEventListener("resize", position);
    vv?.addEventListener("resize", position);
    vv?.addEventListener("scroll", position);
    return () => {
      doc.removeEventListener("pointerdown", outside, true);
      doc.removeEventListener("keydown", escape, true);
      doc.removeEventListener("scroll", position, true);
      win.removeEventListener("resize", position);
      vv?.removeEventListener("resize", position);
      vv?.removeEventListener("scroll", position);
    };
  }, [open, doc, items.length]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const toggle = () => {
    setIndex(Math.max(0, items.findIndex(i => i.value === value)));
    setOpen(v => !v);
  };
  const keyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) toggle();
      else setIndex(i => (i + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
    } else if (open && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault(); choose(items[index]?.value ?? value);
    } else if (event.key === "Escape") setOpen(false);
  };
  return <>
    <button ref={anchor} type="button" className={"compressed-choice " + className} data-toolbar-item
      role="combobox" aria-label={label} aria-expanded={open} aria-haspopup="listbox" disabled={disabled}
      onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={toggle} onKeyDown={keyDown}>
      <span className="compressed-choice-label">{items.find(item => item.value === value)?.label ?? label}</span>
      <EditorIcon name="chevron-down" />
    </button>
    {open && doc && createPortal(
      <div ref={popup} role="listbox" aria-label={label} className="compressed-choice-menu" style={style}>
        {items.map((item, i) => <button key={item.value} type="button" role="option" aria-selected={item.value === value}
          data-highlighted={index === i} className="compressed-choice-option"
          onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={() => choose(item.value)}>
          <span>{item.label}</span>{item.value === value && <EditorIcon name="check" />}
        </button>)}
      </div>, doc.body)}
  </>;
}
