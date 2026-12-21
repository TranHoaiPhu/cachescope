{
  description = "Offline prompt cache analyzer, root-cause waste debugger, and 5m vs 1h TTL ROI simulator for Claude Code, Pi, and Codex CLI";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs: rec {
        cachescope = pkgs.rustPlatform.buildRustPackage {
          pname = "cachescope";
          version = "0.2.0";
          src = ./rust;
          cargoLock.lockFile = ./rust/Cargo.lock;
          meta = with pkgs.lib; {
            description = "Offline prompt cache analyzer and 5m vs 1h TTL ROI simulator for Claude Code, Pi, and Codex CLI";
            homepage = "https://github.com/TranHoaiPhu/cachescope";
            license = licenses.mit;
            mainProgram = "cachescope";
          };
        };
        default = cachescope;
      });
    };
}
