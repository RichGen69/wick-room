# RunPod worker image (file only)

Not built, not pushed, no template created, no pod run. Go-live steps
(each needs Richard's budget approval first): build the real
Unreal + PixelStreaming2 image, push to a registry, create a RunPod
template, set `RUNPOD_API_KEY` + template id in the API env, flip
`RUNPOD_DRY_RUN=false` only with `WICK_ORCHESTRATION_MODE=live` and
`WICK_ORCHESTRATION_LIVE_APPROVED=true`. Kill switch: `RUNPOD_DRY_RUN=true`
forces simulated provisioning regardless of everything else.
