import { Compass, Hexagon, Palette, Sparkles, Terminal, Wand2 } from '../components/icons';

export const FAMILY_ICON = {
  classic: Palette,
  glass: Sparkles,
  terminal: Terminal,
  blueprint: Compass,
  kestrel: Hexagon,
  wizardry: Wand2,
};

export const getFamilyIcon = (family) => FAMILY_ICON[family] ?? Palette;
