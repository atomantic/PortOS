// Touch-target classes shared by the Git tab's branch rows and section actions.
// Coarse pointers get the 44px minimum hit area. The static hitAreas guard only
// resolves same-file class constants, so statically icon-only buttons repeat the
// pointer-coarse literals beside `${iconBtnCls}`.
export const iconBtnCls = 'p-1.5 min-h-[40px] min-w-[40px] pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center justify-center';
export const touchBtnCls = 'min-h-[40px] pointer-coarse:min-h-11';
