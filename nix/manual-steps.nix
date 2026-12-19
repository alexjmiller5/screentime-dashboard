# Human steps nix cannot perform. Published to the host's `manual.steps` option
# when the consuming configuration declares one (a manual renderer); no-op otherwise.
{ config, lib, options, ... }:
{
  config = lib.optionalAttrs (options ? manual.steps) {
    manual.steps = lib.mkIf (config.services.screentime-ingest.enable && config.services.screentime-ingest.credentialCommand == "") {
      screentime-dashboard-upload = {
        title = "Screentime Dashboard upload device";
        owner = "screentime-dashboard";
        desktop = true;
        body = ''
          Run `screentime-ingest login --no-browser` in a terminal on this Mac's
          desktop (SSH sessions can reject Keychain writes with `User interaction
          is not allowed`). Open the printed link in an authenticated dashboard
          browser, match its approval code, and approve the upload device. The CLI
          stores its own revocable upload credential in macOS Keychain; keep the
          login Keychain unlocked for the watcher and backup hook. Verify an actual
          dashboard Refresh completes, including its import stage. Replacement
          machines enroll again; revoke the replaced uploader in Upload devices.
          `screentime-ingest logout` revokes the current uploader and removes its
          local credential.
        '';
        redo = "On a replacement machine (revoke the old uploader).";
      };
    };
  };
}
