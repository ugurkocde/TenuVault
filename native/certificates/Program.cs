// Uses certificates where Windows keeps them. One JSON request on stdin, one JSON answer on stdout.
//   {"action":"list"}                                         public certificates that have a private key
//   {"action":"sign","store","thumbprint","padding","data"}   SHA-256 RSA signature of data
// Private keys are never read or exported: Windows or the TPM signs.
using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
#if REQUIRE_SIGNATURE
using System.Runtime.InteropServices;
#endif

internal sealed class CertificateError : Exception { public CertificateError(string message) : base(message) { } }

internal static class CertificateProgram {
    const int Limit = 64 * 1024;
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024, RecursionLimit = 8 };

    static int Main() {
        // A key with a Windows prompt nobody answers must not keep this process alive.
        using (new Timer(_ => Environment.Exit(3), null, 55000, Timeout.Infinite)) {
            object answer;
            var code = 0;
            try {
#if REQUIRE_SIGNATURE
                if (!Signature.Valid(System.Reflection.Assembly.GetExecutingAssembly().Location))
                    throw new CertificateError("The Windows certificate helper has an invalid signature.");
#endif
                var input = new char[Limit + 1];
                int read = 0, count;
                using (var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)))
                    while (read < input.Length && (count = reader.Read(input, read, input.Length - read)) > 0) read += count;
                if (read > Limit) throw new CertificateError("The certificate request is too large.");
                answer = Handle(Json.DeserializeObject(new string(input, 0, read)) as Dictionary<string, object>);
            } catch (CertificateError e) { answer = new { error = e.Message }; code = 1;
            } catch { answer = new { error = "Windows could not complete the certificate request." }; code = 1; }
            var bytes = new UTF8Encoding(false).GetBytes(Json.Serialize(answer));
            using (var output = Console.OpenStandardOutput()) output.Write(bytes, 0, bytes.Length);
            return code;
        }
    }

    internal static object Handle(Dictionary<string, object> request) {
        if (request == null) throw new CertificateError("Invalid certificate request.");
        var action = Text(request, "action");
        if (action == "list") {
            var found = new List<object>();
            foreach (var location in new[] { StoreLocation.CurrentUser, StoreLocation.LocalMachine }) List(location, found);
            return new { certificates = found };
        }
        if (action == "sign") return new { signature = Convert.ToBase64String(Sign(request)) };
        throw new CertificateError("Unknown certificate request.");
    }

    static string Text(Dictionary<string, object> request, string key) {
        object value;
        if (!request.TryGetValue(key, out value) || !(value is string)) throw new CertificateError("Invalid certificate request.");
        return (string)value;
    }

    static void List(StoreLocation location, List<object> found) {
        var store = new X509Store(StoreName.My, location);
        try { store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly); } catch (CryptographicException) { return; }
        try {
            foreach (var certificate in store.Certificates) {
                try {
                    if (!certificate.HasPrivateKey) continue;
                    // A computer certificate whose key this user may not use cannot sign, so it is not offered.
                    using (var key = certificate.GetRSAPrivateKey()) {
                        if (key == null) continue;
                        found.Add(new { store = location.ToString(), certificate = Convert.ToBase64String(certificate.RawData), provider = Provider(key) });
                    }
                } catch (CryptographicException) { } finally { certificate.Reset(); }
            }
        } finally { store.Close(); }
    }

    static string Provider(RSA key) {
        var cng = key as RSACng;
        if (cng != null) return cng.Key.Provider == null ? "" : cng.Key.Provider.Provider;
        var csp = key as RSACryptoServiceProvider;
        return csp == null ? "" : csp.CspKeyContainerInfo.ProviderName;
    }

    static byte[] Sign(Dictionary<string, object> request) {
        StoreLocation location;
        var place = Text(request, "store");
        if (place == "CurrentUser") location = StoreLocation.CurrentUser;
        else if (place == "LocalMachine") location = StoreLocation.LocalMachine;
        else throw new CertificateError("Invalid certificate store.");
        var thumbprint = Text(request, "thumbprint");
        if (!Regex.IsMatch(thumbprint, "^[0-9A-Fa-f]{40}$")) throw new CertificateError("Invalid certificate thumbprint.");
        var padding = Text(request, "padding");
        if (padding != "pss" && padding != "pkcs1") throw new CertificateError("Invalid signature padding.");
        byte[] data;
        try { data = Convert.FromBase64String(Text(request, "data")); } catch (FormatException) { throw new CertificateError("Invalid certificate request."); }

        var store = new X509Store(StoreName.My, location);
        try { store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly); } catch (CryptographicException) { throw new CertificateError("Windows did not open the certificate store."); }
        try {
            // Trust is Entra ID's decision: it knows exactly this certificate.
            var matches = store.Certificates.Find(X509FindType.FindByThumbprint, thumbprint, false);
            if (matches.Count == 0) throw new CertificateError("The certificate is no longer in the Windows certificate store. Choose another one.");
            RSA key;
            try { key = matches[0].GetRSAPrivateKey(); } catch (CryptographicException) { key = null; }
            if (key == null) throw new CertificateError("Windows does not let this account use the certificate's private key.");
            using (key) {
                try { return key.SignData(data, HashAlgorithmName.SHA256, padding == "pss" ? RSASignaturePadding.Pss : RSASignaturePadding.Pkcs1); }
                catch (CryptographicException) { throw new CertificateError("Windows could not sign with this certificate. Check that this account may use its private key."); }
            }
        } finally { store.Close(); }
    }
}

#if REQUIRE_SIGNATURE
internal static class Signature {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct FileInfo {
        public uint size;
        public string path;
        public IntPtr file, subject;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct TrustData {
        public uint size;
        public IntPtr policy, sip;
        public uint ui, revocation, choice;
        public IntPtr file;
        public uint state;
        public IntPtr stateData, url;
        public uint flags, context;
    }

    [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]
    static extern int WinVerifyTrust(IntPtr hwnd, ref Guid action, ref TrustData data);

    public static bool Valid(string path) {
        var info = new FileInfo { size = (uint)Marshal.SizeOf(typeof(FileInfo)), path = path };
        var file = Marshal.AllocHGlobal(Marshal.SizeOf(info));
        Marshal.StructureToPtr(info, file, false);
        var data = new TrustData { size = (uint)Marshal.SizeOf(typeof(TrustData)), ui = 2, choice = 1, file = file, state = 1, flags = 0x1000 };
        var action = new Guid("00aac56b-cd44-11d0-8cc2-00c04fc295ee");
        var window = new IntPtr(-1);
        try {
            return WinVerifyTrust(window, ref action, ref data) == 0;
        } finally {
            data.state = 2;
            WinVerifyTrust(window, ref action, ref data);
            Marshal.DestroyStructure(file, typeof(FileInfo));
            Marshal.FreeHGlobal(file);
        }
    }
}
#endif
