import { Compass, Hexagon, Palette, Sparkles, Terminal } from '../components/icons';

export const FAMILY_ICON = {
  classic: Palette,
  glass: Sparkles,
  terminal: Terminal,
  blueprint: Compass,
  kestrel: Hexagon,
};

export const getFamilyIcon = (family) => FAMILY_ICON[family] ?? Palette;
