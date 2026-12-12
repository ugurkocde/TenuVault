#include <windows.h>
#include <UserConsentVerifierInterop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Security.Credentials.UI.h>
#include <cstring>
#include <cwchar>
#include <iostream>
#include <string_view>

using namespace winrt::Windows::Security::Credentials::UI;

// Use the desktop interop API with the actual Electron window. A missing API, policy
// refusal, busy device, cancelled prompt or any other result must leave the request pending.
int wmain(int argc, wchar_t **argv) {
    try {
        if (argc != 2) return 1;
        wchar_t *end = nullptr;
        auto owner = reinterpret_cast<HWND>(wcstoull(argv[1], &end, 16));
        if (!owner || *end != L'\0' || !IsWindow(owner) || GetForegroundWindow() != owner) return 1;
        char line[256];
        if (!std::cin.getline(line, sizeof(line)) || strncmp(line, "TenuVault Local MCP ", 20) != 0) return 1;

        winrt::init_apartment(winrt::apartment_type::multi_threaded);
        auto factory = winrt::get_activation_factory<UserConsentVerifier, ::IUserConsentVerifierInterop>();
        auto message = winrt::to_hstring(std::string_view(line));
        winrt::Windows::Foundation::IAsyncOperation<UserConsentVerificationResult> operation{nullptr};
        winrt::check_hresult(factory->RequestVerificationForWindowAsync(owner, static_cast<HSTRING>(winrt::get_abi(message)),
            winrt::guid_of<decltype(operation)>(), winrt::put_abi(operation)));
        if (operation.get() != UserConsentVerificationResult::Verified || !IsWindow(owner)) return 1;
        std::cout << "verified" << std::endl;
        return 0;
    } catch (...) {
        return 1;
    }
}
