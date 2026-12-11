using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

// This test process runs outside the agent's Job. It opens only the synthetic
// processes held at the readiness barrier, before the parent can request exit.
public static class ContainmentObserver
{
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    public static int Main(string[] args) {
        var handles = new IntPtr[args.Length - 1]; // supervisor, then children in fixture role order
        try {
            for (int i = 0; i < handles.Length; i++) {
                handles[i] = OpenProcess(0x101000, false, uint.Parse(args[i + 1])); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
                if (handles[i] == IntPtr.Zero || WaitForSingleObject(handles[i], 0) != 258) return 2;
            }
            File.WriteAllText(args[0], "ready");
            if (WaitForSingleObject(handles[0], 15000) != 0) return 3;
            var elapsed = Stopwatch.StartNew();
            var immediate = new uint[handles.Length];
            for (int i = 1; i < handles.Length; i++) immediate[i] = WaitForSingleObject(handles[i], 0);
            uint supervisorCode;
            if (!GetExitCodeProcess(handles[0], out supervisorCode)) return 4;
            for (int i = 1; i < handles.Length; i++) {
                // All roles share a two-second deadline, far below the 30s fixture self-exit.
                uint remaining = (uint)Math.Max(0L, 2000L - elapsed.ElapsedMilliseconds);
                uint bounded = WaitForSingleObject(handles[i], remaining);
                long microseconds = elapsed.ElapsedTicks * 1000000L / Stopwatch.Frequency;
                uint childCode;
                if (!GetExitCodeProcess(handles[i], out childCode)) return 5;
                Console.WriteLine("{0} {1} {2} {3} {4}", supervisorCode, immediate[i], bounded, microseconds, childCode);
            }
            return 0;
        } finally {
            foreach (IntPtr handle in handles) if (handle != IntPtr.Zero) CloseHandle(handle);
        }
    }
}
