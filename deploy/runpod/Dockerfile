# RunPod GPU worker image — FILE ONLY. Not built, not pushed, no pod
# created. Building/pushing/running this spends GPU money and needs
# Richard's explicit budget approval (see docs/GO_LIVE_RUNBOOK.md).
# Base image is a placeholder for the real Unreal/PS2 runtime image.
FROM nvidia/cuda:12.4.1-runtime-ubuntu22.04
WORKDIR /worker
COPY entrypoint.sh /worker/entrypoint.sh
RUN chmod +x /worker/entrypoint.sh
# Unreal build + PixelStreaming2 signalling land here at go-live.
ENTRYPOINT ["/worker/entrypoint.sh"]
