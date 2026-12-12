# repic

Recreate a photo from the same spot. Pick an old picture, see it laid over your
camera, line things up and shoot, then compare then and now.

Live at https://repic.gregorykosmacek.com (installable as a PWA).

Plain HTML, CSS and JavaScript with no build step. Photos never leave the device.

## Run locally

    python3 -m http.server 8920

The camera only works on `localhost` or over HTTPS.

## Deploy

GitHub Pages serves the `main` branch; push to publish.
