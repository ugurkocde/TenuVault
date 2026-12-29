using System;
using System.IO;
using System.Collections.Generic;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using System.IO.Pipes;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// One tenant per service. The installer supplies only a tenant GUID and operator group SID.
// No caller chooses a worker path, service account, directory, or executable.
sealed class ManagedBackup : ServiceBase {
    const string Prefix = "TenuVaultBackup-";
    static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    readonly string tenant;
    readonly SecurityIdentifier group;
    readonly bool roles;
    string lastAcl;
    const int ResponseLimit = 1048576;
    Process worker;
    volatile bool stopping;
    NamedPipeServerStream listener;
    NamedPipeServerStream workerPipe;
    BufferedStream workerResponses;
    readonly object logLock = new object();
    string logFile;
    volatile string phase = "service start";
    int startupFinished;

    // Fixed phase names and numeric codes only. Do not copy exception text or process output.
    void Log(string message) {
        lock (logLock) {
            try {
                var file = new FileInfo(logFile);
                if (file.Exists && file.Length >= 32768) File.Delete(logFile);
                File.AppendAllText(logFile, DateTime.UtcNow.ToString("o") + " " + message + "\n", Utf8);
            } catch { } // Diagnostics must not prevent service operation.
        }
    }

    void Phase(string name) {
        phase = name;
        Log(name);
    }

    void LogFailure(string where, Exception error) {
        var native = error as System.ComponentModel.Win32Exception;
        Log(where + " " + phase + " " + error.GetType().Name + " HRESULT=0x" + error.HResult.ToString("X8") +
            (native == null ? "" : " Win32=" + native.NativeErrorCode));
    }

    void AbortStartup() {
        stopping = true;
        try {
            if (listener != null) listener.Dispose();
            if (workerPipe != null) workerPipe.Dispose();
            if (worker == null) return;
            // Preserve a natural failure code when the worker is already exiting.
            if (!worker.WaitForExit(300)) worker.Kill();
            if (worker.WaitForExit(2000)) Log("worker exit code=" + worker.ExitCode);
        } catch (Exception e) { LogFailure("cleanup", e); }
    }

    void StartupTimeout(object state) {
        if (Interlocked.Exchange(ref startupFinished, 1) != 0) return;
        Log("startup timeout during " + phase);
        AbortStartup();
        Environment.Exit(1);
    }

    ManagedBackup(string id, string sid, bool rolesEnabled) {
        roles = rolesEnabled;
        tenant = id;
        ServiceName = Prefix + id;
        group = new SecurityIdentifier(sid);
        CanShutdown = true;
    }

    static string Read(Stream input, int limit, bool requireNewline = false) {
        using (var buffer = new MemoryStream()) {
            while (buffer.Length <= limit) {
                int next = input.ReadByte();
                if (next < 0 && requireNewline) throw new EndOfStreamException();
                if (next < 0 || next == 10) return Utf8.GetString(buffer.ToArray()).TrimEnd('\r');
                buffer.WriteByte((byte)next);
            }
            throw new InvalidDataException();
        }
    }

    static string ReadStartupFrame(Stream input, int limit, string expected, Action<string> log) {
        string line;
        try { line = Read(input, limit, true); }
        catch (EndOfStreamException) { log("worker pipe EOF"); throw; }
        catch (InvalidDataException) { log("worker pipe overflow"); throw; }
        catch (DecoderFallbackException) { line = null; }
        if (line == expected) return line;
        log("worker pipe unexpected data");
        throw new InvalidDataException();
    }

    static void Write(Stream output, string text) {
        var bytes = Utf8.GetBytes(text + "\n");
        output.Write(bytes, 0, bytes.Length);
        output.Flush();
    }

    static string Key(string folder) {
        var file = Path.Combine(folder, "service.key");
        if (!File.Exists(file)) {
            var key = new byte[32];
            using (var random = RandomNumberGenerator.Create()) random.GetBytes(key);
            var protectedKey = ProtectedData.Protect(key, null, DataProtectionScope.CurrentUser);
            using (var stream = new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                stream.Write(protectedKey, 0, protectedKey.Length);
                stream.Flush(true);
            }
        }
        return Convert.ToBase64String(ProtectedData.Unprotect(File.ReadAllBytes(file), null, DataProtectionScope.CurrentUser));
    }

    protected override void OnStart(string[] args) {
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), ServiceName);
        var logs = Directory.CreateDirectory(Path.Combine(folder, "Logs"));
        logFile = Path.Combine(logs.FullName, "host-startup.log");
        Phase("service start");
        // Give SCM a wait hint covering cold starts, including profile setup and scanning the new copy.
        RequestAdditionalTime(100000);
        using (var deadline = new Timer(StartupTimeout, null, 90000, Timeout.Infinite)) {
            try {
                StartWorker(folder);
                if (Interlocked.Exchange(ref startupFinished, 1) != 0) throw new System.TimeoutException();
                Phase("ready");
                if (worker.HasExited) throw new EndOfStreamException();
            } catch (Exception e) {
                LogFailure("startup failed during", e);
                if (Interlocked.Exchange(ref startupFinished, 1) == 0) AbortStartup();
                throw;
            }
        }
    }

    void StartWorker(string folder) {
        Phase("prepare worker profile");
        var bin = Path.GetDirectoryName(typeof(ManagedBackup).Assembly.Location);
        var app = Path.Combine(bin, "app", "TenuVault.exe");
        var bytes = new byte[16];
        using (var random = RandomNumberGenerator.Create()) random.GetBytes(bytes);
        var nonce = BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
        var info = new ProcessStartInfo(app, "--managed-worker " + tenant + " " + nonce) {
            WorkingDirectory = folder, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true
        };
        // Inherit only Windows profile and OS paths. Configuration comes from deployment.json.
        info.EnvironmentVariables.Clear();
        foreach (var name in new[] { "SystemRoot", "SystemDrive", "windir", "ProgramFiles", "ProgramFiles(x86)",
            "ProgramData", "COMPUTERNAME", "USERNAME", "USERDOMAIN" }) {
            var value = Environment.GetEnvironmentVariable(name);
            if (!String.IsNullOrEmpty(value)) info.EnvironmentVariables[name] = value;
        }
        // Chromium can need these before the JavaScript entry point sets userData.
        foreach (var name in new[] { "USERPROFILE", "APPDATA", "LOCALAPPDATA" }) {
            var value = Environment.GetEnvironmentVariable(name);
            if (!Directory.Exists(value)) {
                Log("using private fallback for " + name);
                value = Directory.CreateDirectory(Path.Combine(folder, "Profile", name)).FullName;
            }
            info.EnvironmentVariables[name] = value;
        }
        info.EnvironmentVariables["TEMP"] = info.EnvironmentVariables["TMP"] =
            Directory.CreateDirectory(Path.Combine(folder, "Profile", "Temp")).FullName;
        info.EnvironmentVariables["PATH"] = Environment.SystemDirectory;
        Phase("create worker pipe");
        var user = WindowsIdentity.GetCurrent().User;
        // The command-line nonce is public. Before starting the worker we own the first
        // pipe instance, reject remote clients and grant only the service SID access.
        // Verify the connecting PID against this launch before sending the key.
        workerPipe = LocalPipe("TenuVaultWorker-" + tenant + "-" + nonce, user);
        var pending = workerPipe.BeginWaitForConnection(null, null);
        Phase("worker pipe created");
        Phase("start worker process");
        worker = new Process { StartInfo = info, EnableRaisingEvents = true };
        worker.Exited += delegate {
            if (stopping) return;
            Log("worker exit code=" + worker.ExitCode + " during " + phase);
            if (phase == "ready") Environment.Exit(1);
        };
        // Before identity verification the worker cannot trust a log directory. Accept only
        // these fixed milestones, never arbitrary stderr (including Chromium diagnostics).
        worker.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
            switch (e.Data) {
                case "TVS1 process start":
                case "TVS1 identity check":
                case "TVS1 invalid arguments":
                case "TVS1 identity refused":
                case "TVS1 identity timeout":
                case "TVS1 identity failed":
                case "TVS1 startup exception":
                    Log(e.Data);
                    break;
            }
        };
        worker.Start();
        worker.BeginErrorReadLine();
        // Native startup can write to stdout before the main bundle loads. Drain it as opaque bytes.
        var drain = new Thread(delegate() {
            try { worker.StandardOutput.BaseStream.CopyTo(Stream.Null); }
            catch (IOException) { }
        }) { IsBackground = true };
        drain.Start();
        Phase("wait for worker connection");
        // A broken runtime may exit before connecting. Let rollback proceed without waiting for the deadline.
        while (!pending.AsyncWaitHandle.WaitOne(250)) {
            if (worker.HasExited) throw new EndOfStreamException();
        }
        workerPipe.EndWaitForConnection(pending);
        Phase("worker connected");
        uint clientPid;
        if (!GetNamedPipeClientProcessId(workerPipe.SafePipeHandle, out clientPid))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        if (clientPid != (uint)worker.Id || worker.HasExited) throw new UnauthorizedAccessException();
        Phase("worker PID verified");
        workerResponses = new BufferedStream(workerPipe);
        Phase("open protected key");
        var key = Key(folder);
        Phase("send key");
        Write(workerPipe, "TVS1 " + (roles ? "roles " : "operators ") + key);
        Phase("wait for worker READY");
        ReadStartupFrame(workerResponses, 64, "TVS1 READY", Log);
        Phase("create listener");
        listener = LocalPipe(ServiceName, user, roles ? null : group, roles);
        // SCM must not report Running until a round trip through the real listener succeeds.
        // Use the service account itself. The installing administrator need not be an operator.
        var thread = new Thread(Serve) { IsBackground = true };
        thread.Start();
        Phase("connect listener probe");
        using (var probe = OpenClient(ServiceName)) {
            probe.Connect(5000);
            Phase("send listener probe");
            Write(probe, BuildInfo.Handshake);
            if (Read(probe, 256) != BuildInfo.Handshake) throw new InvalidDataException();
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes { public int length; public IntPtr descriptor; public int inherit; }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafePipeHandle CreateNamedPipe(string path, uint mode, uint flags, uint instances, uint output, uint input, uint timeout, ref SecurityAttributes security);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetNamedPipeClientProcessId(SafePipeHandle handle, out uint pid);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool CancelIoEx(SafePipeHandle handle, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool DisconnectNamedPipe(SafePipeHandle handle);

    static NamedPipeServerStream LocalPipe(string name, SecurityIdentifier user, SecurityIdentifier operators = null, bool mutable = false) {
        var acl = new PipeSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new PipeAccessRule(user, PipeAccessRights.FullControl, AccessControlType.Allow));
        if (operators != null) acl.AddAccessRule(new PipeAccessRule(operators, PipeAccessRights.ReadWrite, AccessControlType.Allow));
        var pinned = GCHandle.Alloc(acl.GetSecurityDescriptorBinaryForm(), GCHandleType.Pinned);
        try {
            var sa = new SecurityAttributes { length = Marshal.SizeOf(typeof(SecurityAttributes)), descriptor = pinned.AddrOfPinnedObject() };
            // Duplex, overlapped, first instance only. Reject remote clients at the pipe itself.
            var handle = CreateNamedPipe(@"\\.\pipe\" + name, mutable ? 0x400C0003u : 0x40080003u, 0x08, 1, 65536, 65536, 0, ref sa);
            if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
        } finally { pinned.Free(); }
    }

    static bool Assignable(SecurityIdentifier sid) {
        string value = sid.Value;
        if (value == "S-1-5-32-544") return true;
        if (Regex.IsMatch(value, @"^S-1-12-1-\d+-\d+-\d+-\d+$")) return value != "S-1-12-1-0-0-0-0";
        var match = Regex.Match(value, @"^S-1-5-21-\d+-\d+-\d+-(\d+)$");
        return match.Success && UInt32.Parse(match.Groups[1].Value) >= 1000;
    }

    void RefreshAccess() {
        if (!roles) return;
        string frame = Read(workerResponses, 16384, true);
        if (!frame.StartsWith("ACL ", StringComparison.Ordinal)) throw new InvalidDataException();
        if (lastAcl == frame) return;
        var acl = new PipeSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
        foreach (var value in frame.Substring(4).Split(',')) {
            var sid = new SecurityIdentifier(value);
            if (!Assignable(sid)) throw new UnauthorizedAccessException();
            acl.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.ReadWrite, AccessControlType.Allow));
        }
        // WRITE_DAC on this handle keeps the first instance claimed throughout an edit.
        listener.SetAccessControl(acl);
        lastAcl = frame;
    }

    static string Caller() {
        using (var identity = WindowsIdentity.GetCurrent(true)) {
            if (identity == null || identity.User == null || identity.Groups == null) throw new UnauthorizedAccessException();
            var sids = new List<string>();
            sids.Add(identity.User.Value);
            // WindowsIdentity.Groups filters TOKEN_GROUPS to enabled, non-deny-only, non-logon SIDs.
            foreach (SecurityIdentifier sid in identity.Groups) sids.Add(sid.Value);
            return String.Join(",", sids.ToArray());
        }
    }

    void Serve() {
        var self = WindowsIdentity.GetCurrent().User.Value;
        using (var pipe = listener) {
            long sequence = 0;
            bool ready = false;
            var connectionLock = new object();
            long generation = 0;
            int acceptFailures = 0;
            while (!stopping) {
                try {
                    pipe.WaitForConnection();
                    acceptFailures = 0;
                } catch (Exception e) {
                    if (stopping) return;
                    // A client can open and close before ConnectNamedPipe runs. Framework
                    // still considers the instance disconnected, so reset only the native end.
                    int code = e.HResult & 0xFFFF;
                    if (e is IOException && (code == 232 || code == 109 || code == 233)) {
                        try {
                            if (DisconnectNamedPipe(pipe.SafePipeHandle)) {
                                acceptFailures = 0;
                                continue;
                            }
                        } catch (ObjectDisposedException) { if (stopping) return; }
                    }
                    if (++acceptFailures >= 3) {
                        Log("listener accept failed repeatedly");
                        Environment.Exit(1);
                        return;
                    }
                    Thread.Sleep(150);
                    continue;
                }

                try {
                    long connection;
                    lock (connectionLock) connection = ++generation;
                    // A queued callback can outlive Change or Dispose. Check both the
                    // connection and its current deadline before touching the handle.
                    var stall = new Stopwatch();
                    using (var timeout = new Timer(delegate {
                        lock (connectionLock) {
                            if (generation != connection || !stall.IsRunning || stall.ElapsedMilliseconds < 2500) return;
                            try { CancelIoEx(pipe.SafePipeHandle, IntPtr.Zero); }
                            catch (ObjectDisposedException) { } // Service shutdown.
                        }
                    }, null, Timeout.Infinite, Timeout.Infinite)) {
                        Action arm = delegate {
                            lock (connectionLock) {
                                stall.Restart();
                                // Retry if cancellation landed between two overlapped operations.
                                timeout.Change(2500, 100);
                            }
                        };
                        if (ready) arm();
                        var input = new BufferedStream(pipe);
                        var request = Read(input, 65536, true);
                        lock (connectionLock) {
                            stall.Reset();
                            timeout.Change(Timeout.Infinite, Timeout.Infinite);
                        }
                        if (!ready) Phase("identify listener probe");
                        string actor = null;
                        pipe.RunAsClient(delegate { actor = Caller(); });
                        if (String.IsNullOrEmpty(actor)) throw new UnauthorizedAccessException();
                        if (!ready) {
                            if (actor.Split(',')[0] != self || request != BuildInfo.Handshake) throw new UnauthorizedAccessException();
                            Phase("worker version handshake");
                            Write(workerPipe, request);
                            var reply = ReadStartupFrame(workerResponses, 256, request, Log);
                            RefreshAccess();
                            Phase("return listener probe");
                            ready = true;
                            Write(pipe, reply);
                            arm();
                            input.ReadByte(); // The startup probe closes after reading the handshake.
                            continue;
                        }
                        string prefix = (++sequence).ToString(System.Globalization.CultureInfo.InvariantCulture) + " ";
                        string response;
                        try {
                            Write(workerPipe, prefix + actor + " " + Convert.ToBase64String(Utf8.GetBytes(request)));
                            RefreshAccess();
                            response = Read(workerResponses, ResponseLimit, true);
                            if (!response.StartsWith(prefix, StringComparison.Ordinal)) throw new InvalidDataException();
                        } catch {
                            // A partial frame must never be handed to the next caller.
                            if (!stopping) Environment.Exit(1);
                            return;
                        }
                        // Only stalled client I/O consumes this deadline. Reset it on write progress.
                        var bytes = Utf8.GetBytes(response.Substring(prefix.Length) + "\n");
                        for (int offset = 0; offset < bytes.Length; offset += 32768) {
                            arm();
                            pipe.Write(bytes, offset, Math.Min(32768, bytes.Length - offset));
                        }
                        arm();
                        // One frame per connection. EOF acknowledges the complete reply.
                        // Extra input violates the protocol and ends the connection too.
                        input.ReadByte();
                    }
                } catch (Exception e) {
                    if (!ready && !stopping) LogFailure("listener failed during", e);
                    if (!ready && !stopping) Thread.Sleep(150);
                }
                // A caller that went away leaves the pipe broken, not connected. It still has to be
                // disconnected, or the listener can never accept the next caller.
                finally {
                    lock (connectionLock) {
                        ++generation;
                        try { pipe.Disconnect(); } catch (IOException) { } catch (InvalidOperationException) { }
                    }
                }
            }
        }
    }

    protected override void OnStop() {
        stopping = true;
        if (listener != null) listener.Dispose();
        if (workerPipe != null) workerPipe.Dispose();
        if (worker != null && !worker.HasExited) {
            for (int attempt = 0; attempt < 15; attempt++) {
                if (stopping) { try { RequestAdditionalTime(15000); } catch (InvalidOperationException) { } }
                if (worker.WaitForExit(10000)) return;
            }
            if (!worker.HasExited) worker.Kill();
        }
    }
    protected override void OnShutdown() { OnStop(); }

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetNamedPipeServerProcessId(SafePipeHandle handle, out uint pid);

    static NamedPipeClientStream OpenClient(string name) {
        return new NamedPipeClientStream(".", name, PipeAccessRights.ReadWrite, PipeOptions.None, TokenImpersonationLevel.Identification, HandleInheritability.None);
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ServiceStatus {
        public uint Type, State, Accepted, Exit, SpecificExit, Checkpoint, Hint, ProcessId, Flags;
    }
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool QueryServiceStatusEx(IntPtr service, int level, out ServiceStatus status, int size, out int needed);

    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr OpenSCManager(string machine, string database, uint access);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr OpenService(IntPtr manager, string name, uint access);
    [DllImport("advapi32.dll")]
    static extern bool CloseServiceHandle(IntPtr handle);

    static int Client(string name, string request, int wait) {
        var manager = OpenSCManager(null, null, 1);
        if (manager == IntPtr.Zero) return 1;
        try {
            var handle = OpenService(manager, name, 4);
            if (handle == IntPtr.Zero) {
                int error = Marshal.GetLastWin32Error();
                return error == 1060 ? 3 : error == 5 ? 4 : 1;
            }
            try { return Exchange(name, request, handle, wait); }
            finally { CloseServiceHandle(handle); }
        } finally { CloseServiceHandle(manager); }
    }

    static int Exchange(string name, string request, IntPtr handle, int wait) {
        ServiceStatus status;
        int needed, size = Marshal.SizeOf(typeof(ServiceStatus));
        if (!QueryServiceStatusEx(handle, 0, out status, size, out needed) || status.ProcessId == 0) return 1;
        string reply;
        using (var pipe = OpenClient(name)) {
            try { pipe.Connect(wait); }
            catch (UnauthorizedAccessException) { return 4; }
            // Another request can hold the single pipe longer than this wait. The wait then ends with
            // ERROR_SEM_TIMEOUT (121). A timeout without that error means there is no pipe to wait for.
            catch (IOException e) { if ((e.HResult & 0xFFFF) == 121) return 5; throw; }
            catch (System.TimeoutException) { return 1; }
            uint pid;
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid) || pid == 0) return 2;
            if (!QueryServiceStatusEx(handle, 0, out status, size, out needed) || status.ProcessId != pid) return 2;
            Write(pipe, request);
            reply = Read(new BufferedStream(pipe), ResponseLimit, true);
        }
        // Release the instance even if the desktop is slow to consume stdout.
        Write(Console.OpenStandardOutput(), reply);
        return 0;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    static void ContainWorkerTree() {
        // Join before launching Electron so even its earliest children inherit the job.
        // The service owns the only handle. Windows closes it on normal or abrupt exit.
        const uint KillOnJobClose = 0x2000;
        const int JobObjectExtendedLimitInformation = 9;
        var job = CreateJobObject(IntPtr.Zero, null);
        var limits = new ExtendedLimits();
        limits.Basic.Flags = KillOnJobClose;
        using (var host = Process.GetCurrentProcess()) {
            if (job == IntPtr.Zero ||
                !SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)) ||
                !AssignProcessToJobObject(job, host.Handle))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }
    }

    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool LookupAccountSid(string system, byte[] sid, StringBuilder name, ref uint length,
        StringBuilder domain, ref uint domainLength, out int use);

    static int Resolve(string value) {
        var sid = value.StartsWith("S-1-", StringComparison.OrdinalIgnoreCase) ? new SecurityIdentifier(value) :
            (SecurityIdentifier)new NTAccount(value).Translate(typeof(SecurityIdentifier));
        if (!Assignable(sid)) return 4;
        if (sid.Value.StartsWith("S-1-12-1-", StringComparison.Ordinal)) {
            Write(Console.OpenStandardOutput(), new JavaScriptSerializer().Serialize(new { sid = sid.Value, kind = "entra" }));
            return 0;
        }
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        uint size = 1024, domainSize = 1024;
        var name = new StringBuilder((int)size);
        var domain = new StringBuilder((int)domainSize);
        int use;
        if (!LookupAccountSid(null, bytes, name, ref size, domain, ref domainSize, out use) ||
            (use != 1 && use != 2 && use != 4 && use != 5)) return 4;
        var result = new { sid = sid.Value, name = (domain.Length == 0 ? "" : domain.ToString() + "\\") + name.ToString(),
            kind = use == 1 ? "user" : "group" };
        Write(Console.OpenStandardOutput(), new JavaScriptSerializer().Serialize(result));
        return 0;
    }

    static string Mode(string tenant) {
        using (var service = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\" + Prefix + tenant)) {
            if (service == null) return "none";
            string image = service.GetValue("ImagePath") as string;
            var match = Regex.Match(image ?? "", @"^""[^""]+"" service " + tenant + @" (S-1-[0-9-]+)( roles)?\z");
            if (!match.Success || !Assignable(new SecurityIdentifier(match.Groups[1].Value))) throw new InvalidDataException();
            return match.Groups[2].Success ? "roles" : "operators";
        }
    }

    static int Main(string[] args) {
        try {
            if (args.Length < 2) return 2;
            if (args[0] == "resolve" && args.Length == 2) return Resolve(args[1]);
            var tenant = Guid.ParseExact(args[1], "D").ToString("D");
            if (args[0] == "identity" && args.Length == 2) {
                IdentityReference expected;
                try { expected = new NTAccount("NT SERVICE", Prefix + tenant).Translate(typeof(SecurityIdentifier)); }
                catch (IdentityNotMappedException) { return 4; } // No virtual account before installation.
                if (!expected.Equals(WindowsIdentity.GetCurrent().User)) return 4;
                Write(Console.OpenStandardOutput(), Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), Prefix + tenant));
                return 0;
            }
            if (args[0] == "mode" && args.Length == 2) {
                Write(Console.OpenStandardOutput(), Mode(tenant));
                return 0;
            }
            bool probe = args[0] == "client" && args.Length == 3 && args[2] == "--no-wait";
            if (probe || ((args[0] == "client" || args[0] == "session") && args.Length == 2)) {
                var input = new BufferedStream(Console.OpenStandardInput());
                do {
                    var request = Read(input, 65536);
                    if (request.Length == 0) return 0;
                    // Session is strictly sequential. Any failed exchange ends the process
                    // without a response: unavailable=1, identity=2, absent=3, denied=4, busy=5.
                    var code = Client(Prefix + tenant, request, probe ? 250 : 5000);
                    if (code != 0) return code;
                } while (args[0] == "session");
                return 0;
            }
            if (args[0] != "service" || !(args.Length == 3 || (args.Length == 4 && args[3] == "roles"))) return 2;
            if (!Assignable(new SecurityIdentifier(args[2]))) return 4;
            ContainWorkerTree();
            ServiceBase.Run(new ManagedBackup(tenant, args[2], args.Length == 4));
            return 0;
        } catch (Exception e) { Console.Error.WriteLine(e.GetType().Name); return 1; }
    }
}
