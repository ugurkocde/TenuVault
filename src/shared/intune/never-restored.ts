/** What a directory restore never writes, with the reason shown to the admin. */
export const NEVER_RESTORED = {
  "Application and service principal credentials": "Secrets and private keys were never backed up.",
  "Federated identity credentials": "Trust credentials must be established again by the owner.",
  "User passwords and authentication methods": "Sign-in credentials were never backed up. A recreated account needs sign-in setup in Entra.",
  "Dynamic group members": "Membership follows the restored rule and is not written directly.",
  "Microsoft first-party service principals": "Microsoft manages these service identities.",
  "Activated PIM instances": "An activation cannot be replayed as an assignment or eligibility.",
  "On-premises synchronized objects": "The source directory owns these objects, including formerly synced identities.",
  Devices: "Devices are created by device registration.",
  Domains: "Domain ownership and federation cannot be recovered by replaying a backup.",
} as const
