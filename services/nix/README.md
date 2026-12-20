# Self-hosting on NixOS

The files in this directory are meant to be imported into a host's
configuration.nix. They provide the necessary data to run both a signaling
relay and mailbox service locally, using the service implementations bundled
with Bramble. Also included is the configuration for two matching virtual
hosts, using NGINX as a HTTPS/WSS proxy.

## Prepare flake.nix

Add the following to your flake.nix file:

```nix
inputs.bramble.url = "github:bramble-sh/bramble";
```

## Expand configuration.nix

Copy the files from `services/nix` to `/etc/nixos/bramble` and add them to your
Git tree. Then, add imports to your configuration.nix file:

```nix
{ inputs, ... }
{
  imports = [
    ./bramble/nginx.nix
    ./bramble/systemd.nix
    # ...
  ];
}
```

## Create service token file

Create a token file `/etc/bramble/mailbox-token` for the mailbox service. See
[../mailbox/README.md](../mailbox/README.md) for details. Here are two possible
ways to do it:

```sh
umask 077
mkdir -p /etc/bramble
# Method 1: Use OpenSSL
openssl >/etc/bramble/mailbox-token rand -hex 17
# Method 2: Use pwgen
# pwgen >/etc/bramble/mailbox-token -s 17 1
```

## Test the new configuration

Now you can run `nixos-rebuild test`.
