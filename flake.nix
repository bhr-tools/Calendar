{
  description = "Calendar — Minimalist time-blocking calendar with CalDAV, Rosé Pine design & Vim navigation";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
    kit = {
      url = "github:bhr-tools/kit";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, flake-utils, kit }:
    let
      # Supported systems
      supportedSystems = [ "x86_64-linux" "aarch64-linux" ];

      # Package definitions per architecture
      systemOutputs = flake-utils.lib.eachSystem supportedSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
        in
        {
          packages = rec {
            calendar = pkgs.buildGoModule {
              pname = "calendar";
              version = "1.0.0";
              src = ./.;

              subPackages = [ "cmd/server" ];
              vendorHash = null;

              postInstall = ''
                if [ -f "$out/bin/server" ]; then
                  mv "$out/bin/server" "$out/bin/calendar"
                fi
              '';

              meta = with pkgs.lib; {
                description = "Minimalist time-blocking calendar with CalDAV, Rosé Pine design & Vim navigation";
                homepage = "https://github.com/bhr-tools/Calendar";
                license = licenses.mit;
                mainProgram = "calendar";
              };
            };
            default = calendar;
          };

          apps = rec {
            calendar = flake-utils.lib.mkApp {
              drv = self.packages.${system}.calendar;
              name = "calendar";
            };
            default = calendar;
          };

          devShells.default = pkgs.mkShell {
            buildInputs = with pkgs; [
              go
              gopls
              sqlite
              nodejs
            ];
          };
        }
      );

      # Multi-instance NixOS module, shared by the apps (kit/nix/app-module.nix).
      nixosModule = kit.lib.mkAppModule {
        name = "calendar";
        title = "Calendar";
        package = pkgs: self.packages.${pkgs.stdenv.hostPlatform.system}.default;
        dataDir = name: if name == "default" || name == "perso" then "/var/lib/calendar" else "/var/lib/calendar-${name}";
        network = true; # subscribed calendars are downloaded
        extraOptions = { lib, ... }: {
          timezone = lib.mkOption {
            type = lib.types.str;
            default = "Europe/Paris";
            description = "Time zone of events written without one (floating times).";
          };
          refresh = lib.mkOption {
            type = lib.types.str;
            default = "30m";
            description = "Interval between downloads of subscribed calendars (Go duration).";
          };
        };
        extraArgs = inst: [ "-timezone" inst.timezone "-refresh" inst.refresh ];
      };
    in
    systemOutputs // {
      nixosModules.default = nixosModule;
      nixosModules.calendar = nixosModule;
      overlays.default = final: prev: {
        calendar = self.packages.${final.stdenv.hostPlatform.system}.default;
      };
    };
}
