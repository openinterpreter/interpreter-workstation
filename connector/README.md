# Run your own connector

A connector helps your iPhone and computer find each other. They connect
directly when they can. Otherwise the connector forwards encrypted traffic
between them. You can run the server now. Choosing your own connector in the
desktop app is planned for a future update.

The operator can see network addresses, public device identifiers, when devices
connect and how much data they send. The devices encrypt their session end to
end, so the connector cannot read messages, files or screen contents. The app
pass controls use of the relay. Pairing controls access to the computer.

## Before you start

The iPhone app requires iroh-ffi 2.0.0 or newer.

1. Get a small, dedicated **Debian 13** server with an **x86-64** processor,
   2 GB of memory and SSH access. Forwarding traffic can cost money.
2. Point a domain you control, such as `relay.example.org`, at the server.
   Wait for DNS to update. Use a direct DNS record without a web proxy.
3. Allow TCP ports **80** and **443** for certificates and relay traffic,
   **UDP 7842** for direct connection discovery, and SSH from your network.
   The installer adds a firewall that drops other incoming connections.
   Keep the server console available in case you lose SSH access.

## Install

On the server, install Git if needed. Replace `relay.example.org` with your
domain and run this command. If SSH uses a different port, replace `22` too.

```sh
git clone --depth 1 --filter=blob:none --sparse https://github.com/openinterpreter/interpreter-workstation.git &&
  cd interpreter-workstation && git sparse-checkout set connector &&
  sudo ./connector/install.sh relay.example.org 22
```

Enter an email address for Let's Encrypt. The installer downloads the
iroh relay, checks its SHA-256 and starts it with systemd. The default domain
is `connect.openinterpreter.com`. For your own server, always supply your domain.

Each fresh installation generates its own random app pass. Reinstalling keeps
it. Only the administrator can read the saved pass in the server's
`app-pass` file. Anyone with the pass can use your bandwidth. Keep it out of
URLs, issues and screenshots.

## Verify and update

Give the server a minute to get its certificate. From another computer, run
`curl -fsS https://relay.example.org/healthz` with your domain. A successful
response means the connector is answering over HTTPS. If it fails, check DNS,
the ports above and `sudo systemctl status iroh-relay` on the server.

`sudo relay-firewall show` shows this month's usage. The firewall stops
outgoing relay traffic at 1,000 GB until the next month. Your provider may
count traffic differently.

To update, find the **iroh-relay** Linux x86-64 musl archive and its SHA-256
on the [iroh releases page](https://github.com/n0-computer/iroh/releases).
Replace both words in `sudo relay-update VERSION SHA256` with the version
without its leading `v` and the archive's checksum. The updater checks the
download and tries to restore the previous binary if the health check fails.
