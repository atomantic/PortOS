export default function StatCard({ label, value, suffix, valueClass = 'text-white', icon }) {
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-3 text-center">
      <div className={`text-2xl font-mono font-bold flex items-center justify-center gap-1.5 ${valueClass}`}>
        {icon}
        {value}
        {suffix && <span className="text-xs font-normal text-gray-500 self-end mb-1">{suffix}</span>}
      </div>
      <div className="text-xs text-gray-500">{label}</div>
    </div>
  );
}

