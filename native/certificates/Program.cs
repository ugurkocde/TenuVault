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
