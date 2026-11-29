import { useColorScheme, useWindowDimensions } from 'react-native';

// card: a surface a step off the paper, so groups read as soft cards instead of ruled boxes
const THEMES = {
  signal: { paper: '#F1EFE9', ink: '#16130F', sig: '#FF4400', onInk: '#F1EFE9', card: '#FBFAF7' },
  night: { paper: '#0B0B0B', ink: '#EDEDEA', sig: '#FF5A1F', onInk: '#0B0B0B', card: '#181817' },
};

function mix(a, b, p) {
  const ch = (h, i) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2].map((i) => Math.round(ch(a, i) * p + ch(b, i) * (1 - p)).toString(16).padStart(2, '0')).join('')}`;
}

// the desktop app's own palette (public/workspace.css), used when the screen is wide like the desktop:
// iPhone Duo open. paper: the chat; side: the sidebar; card: raised panels; bubble: your messages
const DESK = {
  light: { paper: '#FFFFFF', side: '#FAFAFA', card: '#F6F6F7', bubble: '#F2F2F3', ink: '#18181B', ink2: '#71717A', ink3: '#A1A1AA', sec: '#3F3F46', rule: '#E9E9EC', ruleStrong: '#D4D4D8', wash: '#F2F2F3', selected: '#EDEDED', sig: '#E5602F', sigWash: '#FCEFE8', onInk: '#FFFFFF', ok: '#2FA36B' },
  dark: { paper: '#0B0B0C', side: '#111113', card: '#161618', bubble: '#1D1D20', ink: '#F1F2F5', ink2: '#8E9097', ink3: '#5F6168', sec: '#C4C6CC', rule: '#1F1F21', ruleStrong: '#2E2E31', wash: '#1D1D20', selected: '#232326', sig: '#EE8450', sigWash: '#3A2A22', onInk: '#0B0B0C', ok: '#4FC386' },
};

// wide enough for the sidebar and a chat beside it, and tall enough that it is not a phone on its side
export const isWide = ({ width, height }) => width >= 700 && height >= 500;
export const useDesk = () => isWide(useWindowDimensions());

export function useTheme() {
  const dark = useColorScheme() === 'dark';
  const desk = useDesk();
  if (desk) return { ...DESK[dark ? 'dark' : 'light'], desk: true };
  const t = THEMES[dark ? 'night' : 'signal'];
  return {
    ...t, ink2: mix(t.ink, t.paper, 0.62), ink3: mix(t.ink, t.paper, 0.4), rule: mix(t.ink, t.paper, 0.1), wash: mix(t.ink, t.paper, 0.05),
    sigWash: mix(t.sig, t.paper, 0.1), side: t.paper, bubble: t.ink, sec: t.ink, selected: t.card, ruleStrong: mix(t.ink, t.paper, 0.2), ok: '#2FA36B',
  };
}


export const FONT = {
  display: 'BigShouldersDisplay_500Medium',
  mono: 'FragmentMono_400Regular',
  sans: 'Geist_400Regular',
  sansMedium: 'Geist_500Medium',
};

// corner radii, used with the continuous (squircle) curve iOS draws its own cards with
export const R = { card: 22, row: 16, bubble: 20, chip: 12, pill: 999 };
export const round = (r) => ({ borderRadius: r, borderCurve: 'continuous' });

export const KINDS = ['claude', 'codex', 'gemini', 'opencode', 'cursor-agent', 'shell'];
