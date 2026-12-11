'use strict';
/**
 * openvibe-sdk/cam: the OpenVibe camera element, from https://openvibe.cam/embed/ov-camera.js.
 *
 *   In an app: import { defineOvCamera } from the package's cam entry.
 *   await defineOvCamera();
 *   const camera = document.querySelector('ov-camera');
 *   camera.addEventListener('ov-camera:capture', (event) => upload(event.detail.blob));
 *
 * The embed itself is OpenVibe.Cam's framework-free custom element. This loader only injects one
 * <script> per origin (the page may already include it) and resolves to the class once the browser
 * has defined it. Nothing here touches the camera: the element starts only from a click or an
 * explicit start(), and its default upload="off" means a capture never leaves the page.
 *
 *   <ov-camera facing="user" filters="none,mono,warm" timer="3" mode="photo" upload="off"></ov-camera>
 *
 * Browser-only by nature; in Node the call rejects and the module still loads (the types and the
 * pack test import it). Pass `src` to self-host the same element file.
 */
const OV_CAMERA_SRC = 'https://openvibe.cam/embed/ov-camera.js';
// The kit at its versioned URL (the query names the version), so Cloudflare never hands the integrity check an older
// copy cached under the plain URL (Cam #116, 11-09). A Cam release that changes the kit ships with these two lines.
const CAM_KIT_SRC = 'https://openvibe.cam/embed/cam-kit.js?v=kl3F2X7Nsbid';
const CAM_KIT_SRI = 'sha384-kl3F2X7Nsbid7Ono8Hgl02mz3pe7rFZdcLwl3CxzLbrsTStW2bYUrnhsAYKQKaSM';   // Cam #295 (12-11)
// The shared capture core, from the calling site's own /shared/, never another origin.
const CAPTURE_PATH = '/shared/ov-capture.js';

// One promise per src: a second call while the script is in flight gets the same load, never a second tag.
const pending = new Map();
let kitPending = null;
let capturePending = null;

/** Load Cam's in-page recorder once. The pinned script gives the calling site a File. */
function loadCamKit() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return Promise.reject(new Error('openvibe-sdk/cam: open() needs a browser.'));
    if (window.OpenVibeCam && typeof window.OpenVibeCam.open === 'function') return Promise.resolve(window.OpenVibeCam);
    if (kitPending) return kitPending;
    kitPending = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = CAM_KIT_SRC;
        script.integrity = CAM_KIT_SRI;
        script.crossOrigin = 'anonymous';
        script.async = true;
        script.addEventListener('load', () => {
            if (window.OpenVibeCam && typeof window.OpenVibeCam.open === 'function') resolve(window.OpenVibeCam);
            else reject(new Error('openvibe-sdk/cam: Cam kit loaded without OpenVibeCam.open().'));
        });
        script.addEventListener('error', () => { script.remove(); reject(new Error('openvibe-sdk/cam: could not load the Cam kit.')); });
        (document.head || document.documentElement).appendChild(script);
    }).finally(() => { kitPending = null; });
    return kitPending;
}

/** Open Cam on this page. Resolves to a File and metadata after Use this, or null on cancel. */
function open(options = {}) { return loadCamKit().then((kit) => kit.open(options)); }

/**
 * Load the site's own capture core once (the page may already include it) and open a camera through it.
 * Resolves to a MediaStream; the options are OVCapture's: mode, facing, lens, mic, resolution, audio, video.
 */
function loadCapture() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return Promise.reject(new Error('openvibe-sdk/cam: capture() needs a browser.'));
    if (window.OVCapture && typeof window.OVCapture.open === 'function') return Promise.resolve(window.OVCapture);
    if (capturePending) return capturePending;
    let src = CAPTURE_PATH;
    try { src = new URL(CAPTURE_PATH, window.location.href).href; } catch { /* a page without a location */ }
    capturePending = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.dataset.ovCapture = '';
        script.addEventListener('load', () => {
            if (window.OVCapture && typeof window.OVCapture.open === 'function') resolve(window.OVCapture);
            else {
                script.remove();
                reject(new Error(`openvibe-sdk/cam: ${src} loaded but did not define OVCapture.`));
            }
        });
        script.addEventListener('error', () => {
            script.remove();
            reject(new Error(`openvibe-sdk/cam: could not load ${src}`));
        });
        (document.head || document.documentElement).appendChild(script);
    }).finally(() => { capturePending = null; });
    return capturePending;
}

/** Open a camera through the site's own OVCapture. Resolves to a MediaStream. */
function capture(options = {}) { return loadCapture().then((core) => core.open(options)); }

async function cameraSettings(token, method, body) {
    if (typeof token !== 'string' || !token) throw new TypeError('A person’s Network token is required.');
    const response = await fetch('https://openvibe.cam/api/v1/me/camera-settings', {
        method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || 'Could not load camera settings');
    return data;
}

/** Camera choices follow a signed-in person across sites. Server callers forward the person's token. */
const settings = Object.freeze({
    get: ({ token }) => cameraSettings(token, 'GET'),
    put: ({ token, values }) => cameraSettings(token, 'PUT', values),
});

/**
 * Inject the <ov-camera> embed once and resolve to the element class.
 * @param {{ src?: string }} [options]
 * @returns {Promise<CustomElementConstructor>}
 */
function defineOvCamera(options = {}) {
    const src = String((options && options.src) || OV_CAMERA_SRC);
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return Promise.reject(new Error('openvibe-sdk/cam: defineOvCamera() needs a browser with custom elements.'));
    }
    const defined = () => (window.customElements ? window.customElements.get('ov-camera') : undefined);
    const already = defined();
    if (already) return Promise.resolve(already);
    if (pending.has(src)) return pending.get(src);

    const load = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.dataset.ovCamera = '';
        script.addEventListener('load', () => {
            const ctor = defined();
            if (ctor) resolve(ctor);
            else reject(new Error(`openvibe-sdk/cam: ${src} loaded but did not define <ov-camera>.`));
        });
        script.addEventListener('error', () => {
            script.remove();
            reject(new Error(`openvibe-sdk/cam: could not load ${src}`));
        });
        (document.head || document.documentElement).appendChild(script);
    }).finally(() => pending.delete(src));

    pending.set(src, load);
    return load;
}

module.exports = { defineOvCamera, OV_CAMERA_SRC, CAM_KIT_SRC, CAM_KIT_SRI, loadCamKit, open, capture, settings };
