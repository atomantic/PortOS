/** The m:ss clock the Cast & Sets direction prompt and check-in sheet both print song times with. */
export const fmtTime = (sec) => {
  const s = Math.max(0, Number(sec) || 0);
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};
