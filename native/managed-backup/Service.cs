using System;
using System.IO;
using System.IO.Pipes;
using System.Diagnostics;
using System.Management;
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
    Process worker;
    volatile bool stopping;
    NamedPipeServerStream listener;

    ManagedBackup(string id, string sid) {
        tenant = id;
        ServiceName = Prefix + id;
        group = new SecurityIdentifier(sid);
        CanShutdown = true;
    }

    static string Read(Stream input, int limit) {
        using (var buffer = new MemoryStream()) {
            while (buffer.Length <= limit) {
                int next = input.ReadByte();
                if (next < 0 || next == 10) return Utf8.GetString(buffer.ToArray()).TrimEnd('\r');
                buffer.WriteByte((byte)next);
            }
            throw new InvalidDataException();
        }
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
        var bin = Path.GetDirectoryName(typeof(ManagedBackup).Assembly.Location);
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), ServiceName);
        var app = Path.Combine(bin, "app", "TenuVault.exe");
        var info = new ProcessStartInfo(app, "--managed-worker " + tenant) {
            WorkingDirectory = folder, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        // Allow only Windows profile and OS paths. Exclude NODE_OPTIONS, NODE_PATH,
        // ELECTRON_* and provider overrides. Configuration comes from deployment.json.
        info.EnvironmentVariables.Clear();
        foreach (var name in new[] { "SystemRoot", "SystemDrive", "windir", "ProgramFiles", "ProgramFiles(x86)",
            "ProgramData", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "COMPUTERNAME", "USERNAME", "USERDOMAIN" }) {
            var value = Environment.GetEnvironmentVariable(name);
            if (!String.IsNullOrEmpty(value)) info.EnvironmentVariables[name] = value;
        }
        info.EnvironmentVariables["PATH"] = Environment.SystemDirectory;
        var key = Key(folder);
        worker = new Process { StartInfo = info, EnableRaisingEvents = true };
        worker.Exited += delegate { if (!stopping) Environment.Exit(1); };
        worker.ErrorDataReceived += delegate { }; // Never forward worker diagnostics or tenant data.
        worker.Start();
        worker.BeginErrorReadLine();
        Write(worker.StandardInput.BaseStream, "TVS1 " + key);
        using (var deadline = new Timer(delegate { Environment.Exit(1); }, null, 25000, Timeout.Infinite)) {
            if (Read(worker.StandardOutput.BaseStream, 64) != "TVS1 READY") throw new InvalidDataException();
            var acl = new PipeSecurity();
            var user = WindowsIdentity.GetCurrent().User;
            acl.SetAccessRuleProtection(true, false);
            acl.AddAccessRule(new PipeAccessRule(user, PipeAccessRights.FullControl, AccessControlType.Allow));
            acl.AddAccessRule(new PipeAccessRule(group, PipeAccessRights.ReadWrite, AccessControlType.Allow));
            listener = LocalPipe(acl);
            // SCM must not report Running until a round trip through the real listener succeeds.
            // Use the service account itself. The installing administrator need not be an operator.
            var thread = new Thread(Serve) { IsBackground = true };
            thread.Start();
            using (var probe = OpenClient(ServiceName)) {
                probe.Connect(5000);
                Write(probe, BuildInfo.Handshake);
                if (Read(probe, 256) != BuildInfo.Handshake) throw new InvalidDataException();
            }
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes { public int length; public IntPtr descriptor; public int inherit; }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafePipeHandle CreateNamedPipe(string path, uint mode, uint flags, uint instances, uint output, uint input, uint timeout, ref SecurityAttributes security);

    NamedPipeServerStream LocalPipe(PipeSecurity acl) {
        var pinned = GCHandle.Alloc(acl.GetSecurityDescriptorBinaryForm(), GCHandleType.Pinned);
        try {
            var sa = new SecurityAttributes { length = Marshal.SizeOf(typeof(SecurityAttributes)), descriptor = pinned.AddrOfPinnedObject() };
            // Duplex, overlapped, first instance only. Reject remote clients at the pipe itself.
            var handle = CreateNamedPipe(@"\\.\pipe\" + ServiceName, 0x40080003, 0x08, 1, 65536, 65536, 0, ref sa);
            if (handle.IsInvalid) throw new IOException("Cannot create service pipe");
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
        } finally { pinned.Free(); }
    }

    void Serve() {
        var self = WindowsIdentity.GetCurrent().User.Value;
        using (var pipe = listener) {
            long sequence = 0;
            bool ready = false;
            while (!stopping) {
                try {
                    pipe.WaitForConnection();
                    using (var timeout = new Timer(delegate { try { pipe.Disconnect(); } catch { } }, null, 60000, Timeout.Infinite)) {
                        var request = Read(pipe, 65536);
                        string actor = null;
                        pipe.RunAsClient(delegate { actor = WindowsIdentity.GetCurrent(true).User.Value; });
                        if (String.IsNullOrEmpty(actor)) throw new UnauthorizedAccessException();
                        if (!ready) {
                            if (actor != self || request != BuildInfo.Handshake) throw new UnauthorizedAccessException();
                            Write(worker.StandardInput.BaseStream, request);
                            var reply = Read(worker.StandardOutput.BaseStream, 256);
                            if (reply != request) throw new InvalidDataException();
                            ready = true;
                            Write(pipe, reply);
                            pipe.WaitForPipeDrain();
                            continue;
                        }
                        string prefix = (++sequence).ToString(System.Globalization.CultureInfo.InvariantCulture) + " ";
                        string response;
                        try {
                            Write(worker.StandardInput.BaseStream, prefix + actor + " " + Convert.ToBase64String(Utf8.GetBytes(request)));
                            response = Read(worker.StandardOutput.BaseStream, 262144);
                            if (!response.StartsWith(prefix, StringComparison.Ordinal)) throw new InvalidDataException();
                        } catch {
                            // A partial frame must never be handed to the next caller.
                            if (!stopping) Environment.Exit(1);
                            return;
                        }
                        Write(pipe, response.Substring(prefix.Length));
                        pipe.WaitForPipeDrain();
                    }
                } catch (Exception) { if (!stopping) Thread.Sleep(150); }
                finally { try { if (pipe.IsConnected) pipe.Disconnect(); } catch { } }
            }
        }
    }

    protected override void OnStop() {
        stopping = true;
        if (listener != null) listener.Dispose();
        if (worker != null && !worker.HasExited) {
            worker.StandardInput.Close();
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

    static int Client(string name) {
        using (var service = new ManagementObject("Win32_Service.Name='" + name + "'")) {
            try { service.Get(); }
            catch (ManagementException e) {
                if (e.ErrorCode == ManagementStatus.NotFound) return 3;
                throw;
            }
            if ((uint)service["ProcessId"] == 0) return 1;
        }
        using (var pipe = OpenClient(name)) {
            try { pipe.Connect(5000); }
            catch (UnauthorizedAccessException) { return 4; }
            uint pid;
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid) || pid == 0) return 2;
            using (var service = new ManagementObject("Win32_Service.Name='" + name + "'")) {
                if ((uint)service["ProcessId"] != pid) return 2;
            }
            Write(pipe, Read(Console.OpenStandardInput(), 65536));
            Write(Console.OpenStandardOutput(), Read(pipe, 262144));
            return 0;
        }
    }

    static int Main(string[] args) {
        try {
            var tenant = Guid.ParseExact(args[1], "D").ToString("D");
            if (args[0] == "identity" && args.Length == 2) {
                var expected = new NTAccount("NT SERVICE", Prefix + tenant).Translate(typeof(SecurityIdentifier));
                if (!expected.Equals(WindowsIdentity.GetCurrent().User)) return 4;
                Write(Console.OpenStandardOutput(), Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), Prefix + tenant));
                return 0;
            }
            if (args[0] == "client") return Client(Prefix + tenant);
            if (args[0] != "service" || args.Length != 3) return 2;
            ServiceBase.Run(new ManagedBackup(tenant, args[2]));
            return 0;
        } catch (Exception e) { Console.Error.WriteLine(e.GetType().Name); return 1; }
    }
}
