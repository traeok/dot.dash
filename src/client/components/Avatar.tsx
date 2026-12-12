import { useState } from "react";

function hue(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return hash % 360;
}

function initials(name: string): string {
  const words = name.split(/[\s._-]+/).filter(Boolean);
  const first = words[0]?.[0] ?? "?";
  const second = words.length > 1 ? (words[1]?.[0] ?? "") : "";
  return (first + second).toUpperCase();
}

/** Turns an icon setting into something an <img> can load. */
export function iconSource(icon: string | null): string | null {
  if (!icon) return null;
  if (icon.startsWith("di:")) {
    return `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/${encodeURIComponent(icon.slice(3))}.svg`;
  }
  if (/^https:\/\//.test(icon) || icon.startsWith("/")) return icon;
  return `/icons/${encodeURIComponent(icon)}`;
}

interface AvatarProps {
  name: string;
  icon: string | null;
  size?: number;
  dim?: boolean;
}

/** An icon when one is configured and loads; otherwise initials on a faint tint drawn from the name. */
export function Avatar({ name, icon, size = 32, dim = false }: AvatarProps) {
  const [failed, setFailed] = useState<string | null>(null);
  const source = iconSource(icon);
  const style = {
    width: size,
    height: size,
    borderRadius: Math.round(size * 0.28),
    opacity: dim ? 0.55 : 1,
  };

  if (source && failed !== source) {
    return (
      <span
        className="grid flex-none place-items-center bg-raised-2"
        style={style}
        aria-hidden="true"
      >
        <img
          src={source}
          alt=""
          width={Math.round(size * 0.62)}
          height={Math.round(size * 0.62)}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(source)}
        />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className="avatar grid flex-none place-items-center font-medium"
      style={
        { ...style, fontSize: Math.round(size * 0.375), "--h": hue(name) } as React.CSSProperties
      }
    >
      {initials(name)}
    </span>
  );
}
