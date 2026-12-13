"""Bonded on Modal: one always-on container running the same Node server as Render.

Deploy:  modal deploy deploy/modal_app.py
Needs a Modal secret named `bonded-env` holding BONDED_ENV_KEY (it unseals deploy/env.sealed).
"""
import subprocess

import modal

PORT = 7378
APP_DIR = "/app"

image = (
    modal.Image.debian_slim()
    .apt_install("curl", "ca-certificates")
    .run_commands(
        "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -",
        "apt-get install -y nodejs",
    )
    .add_local_file("package.json", f"{APP_DIR}/package.json", copy=True)
    .add_local_file("package-lock.json", f"{APP_DIR}/package-lock.json", copy=True)
    .add_local_file(".npmrc", f"{APP_DIR}/.npmrc", copy=True)
    .run_commands(f"cd {APP_DIR} && npm ci --no-audit --no-fund")
    .add_local_dir(
        ".",
        APP_DIR,
        ignore=["node_modules", ".env", ".env.*", ".openserv.json", "data", ".git", "openserv/deploy", "BRIEF.md", "*.log"],
    )
)

app = modal.App("bonded")


@app.function(
    image=image,
    secrets=[modal.Secret.from_name("bonded-env")],
    min_containers=1,
    max_containers=1,
    cpu=0.25,
    memory=512,
    timeout=24 * 60 * 60,
)
@modal.concurrent(max_inputs=100)
@modal.web_server(PORT, startup_timeout=180)
def web():
    subprocess.Popen(["npm", "start"], cwd=APP_DIR, env={**__import__("os").environ, "PORT": str(PORT), "BONDED_GRAPH_DAILY_CAP": "65"})  # 25 for the console + 20 live attacks x 2 runs
