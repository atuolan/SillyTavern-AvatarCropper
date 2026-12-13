import { extension_settings, extensionNames } from '../../../extensions.js';
import { saveSettingsDebounced, getRequestHeaders } from '../../../../script.js';
import { callGenericPopup, Popup, POPUP_TYPE, POPUP_RESULT } from '../../../popup.js';
import { user_avatar } from '../../../personas.js';

const EXTENSION_VERSION = '1.2.1';

// 清理旧版本的Base64体积庞大缓存
if (extension_settings.altAvatars) delete extension_settings.altAvatars;
if (extension_settings.avatarCroppedImages) delete extension_settings.avatarCroppedImages;

// 迁移与初始化新的数据结构（快捷按钮显示开关）
if (extension_settings.avatarGalleryPluginEnabled !== undefined) {
    extension_settings.avatarGalleryBtnVisible = extension_settings.avatarGalleryPluginEnabled;
    delete extension_settings.avatarGalleryPluginEnabled;
}
if (extension_settings.avatarClickZoomEnabled !== undefined) {
    extension_settings.avatarGalleryBtnVisible = extension_settings.avatarClickZoomEnabled;
    delete extension_settings.avatarClickZoomEnabled;
}
if (extension_settings.avatarGalleryBtnVisible === undefined) extension_settings.avatarGalleryBtnVisible = true;

if (!extension_settings.userGalleryByPersona) extension_settings.userGalleryByPersona = {};
if (!extension_settings.userGalleryUnassigned) extension_settings.userGalleryUnassigned = [];
if (!extension_settings.userAvatarRotation) extension_settings.userAvatarRotation = {};
// 旧版所有 persona 共用一份用户图库：整份移进“未分配”区，由各 persona 自己认领
if (Array.isArray(extension_settings.userGalleryImages)) {
    for (const path of extension_settings.userGalleryImages) {
        if (!extension_settings.userGalleryUnassigned.includes(path)) extension_settings.userGalleryUnassigned.push(path);
    }
}
delete extension_settings.userGalleryImages;
if (!extension_settings.charGalleryImages) extension_settings.charGalleryImages = {};
if (!extension_settings.avatarThemeBindings) extension_settings.avatarThemeBindings = {};
if (!extension_settings.avatarThemeCrops) extension_settings.avatarThemeCrops = {};

// 结构迁移：适配旧版单图剪裁配置转换为多图独立剪裁配置
if (extension_settings.avatarThemeCrops) {
    for (const theme in extension_settings.avatarThemeCrops) {
        for (const avatarId in extension_settings.avatarThemeCrops[theme]) {
            const val = extension_settings.avatarThemeCrops[theme][avatarId];
            if (typeof val === 'string') {
                const baseImageKey = extension_settings.avatarThemeBindings?.[theme]?.[avatarId] || avatarId;
                extension_settings.avatarThemeCrops[theme][avatarId] = {};
                extension_settings.avatarThemeCrops[theme][avatarId][baseImageKey] = val;
            }
        }
    }
}

// ======================== 头像身份识别 ========================
// 头像属于哪个角色 / persona，一律从酒馆的数据里取，不再从图片网址猜。
// 角色卡脚本、美化主题可以把头像 src 改成任意网址（例如结尾是 =4 的图床链接），
// 照网址猜会得到错误的文件名，绑定也就永远对不上聊天里的头像。

function getStContext() {
    return globalThis.SillyTavern?.getContext?.() ?? null;
}

function isKnownCharacterAvatar(avatarId) {
    return !!getStContext()?.characters?.some((c) => c?.avatar === avatarId);
}

/**
 * 只认酒馆自己的头像网址格式：/thumbnail?type=avatar|persona&file=…、/characters/…、User Avatars/…
 * validate 为 true 时，/characters/ 形式必须是现存角色的头像文件（酒馆放大头像时可能拼出 /characters/4 这种错路径）
 */
function parseAvatarUrl(src, { validate = false } = {}) {
    if (typeof src !== 'string' || !src || src.startsWith('data:') || src.startsWith('blob:')) return null;
    let url;
    try {
        url = new URL(src, window.location.href);
    } catch {
        return null;
    }
    if (url.origin !== window.location.origin) return null;

    if (url.pathname === '/thumbnail') {
        const type = url.searchParams.get('type');
        const file = url.searchParams.get('file');
        if (!file || (type !== 'avatar' && type !== 'persona')) return null;
        return { avatarId: file, isUser: type === 'persona' };
    }

    let path;
    try {
        path = decodeURIComponent(url.pathname);
    } catch {
        return null;
    }
    const charMatch = /^\/characters\/([^/]+)$/.exec(path);
    if (charMatch) {
        if (validate && !isKnownCharacterAvatar(charMatch[1])) return null;
        return { avatarId: charMatch[1], isUser: false };
    }
    const userMatch = /^\/User Avatars\/([^/]+)$/.exec(path);
    if (userMatch) return { avatarId: userMatch[1], isUser: true };
    return null;
}

// 按聊天记录里的这条消息判断头像归属，规则与酒馆 updateMessageElement 一致
function resolveFromMessage(mes, ctx) {
    if (!mes) return null;
    if (mes.is_user) {
        const fromForce = parseAvatarUrl(mes.force_avatar);
        if (fromForce?.isUser) return { avatarId: fromForce.avatarId, isUser: true, via: 'message.force_avatar' };
        return user_avatar ? { avatarId: user_avatar, isUser: true, via: 'user_avatar' } : null;
    }
    if (typeof mes.original_avatar === 'string' && mes.original_avatar && mes.original_avatar !== 'none') {
        return { avatarId: mes.original_avatar, isUser: false, via: 'message.original_avatar' };
    }
    const fromForce = parseAvatarUrl(mes.force_avatar, { validate: true });
    if (fromForce && !fromForce.isUser) return { avatarId: fromForce.avatarId, isUser: false, via: 'message.force_avatar' };
    if (mes.is_system) return null;
    if (ctx?.groupId == null) {
        const character = ctx?.characters?.[ctx.characterId];
        if (character?.avatar && character.avatar !== 'none') {
            return { avatarId: character.avatar, isUser: false, via: 'current character' };
        }
    }
    return null;
}

const zoomSourceImages = new WeakMap();

/** 一张头像图属于谁：{ avatarId, isUser, via }，认不出就返回 null */
function resolveAvatar(img) {
    if (!(img instanceof HTMLImageElement)) return null;
    const ctx = getStContext();

    if (img.id === 'avatar_load_preview') {
        const avatarId = /** @type {HTMLInputElement|null} */ (document.getElementById('avatar_url_pole'))?.value;
        if (avatarId && avatarId !== 'none') return { avatarId, isUser: false, via: 'editor' };
        return null;
    }

    const zoomed = img.closest('.zoomed_avatar');
    if (zoomed) {
        if (zoomed.dataset.acrAvatarId) {
            return { avatarId: zoomed.dataset.acrAvatarId, isUser: zoomed.dataset.acrIsUser === 'true', via: zoomed.dataset.acrVia || 'zoom' };
        }
        const parsed = parseAvatarUrl(img.getAttribute('src'), { validate: true });
        return parsed ? { ...parsed, via: 'zoom src' } : null;
    }

    const mesEl = img.closest('.mes[mesid]');
    const mesid = mesEl?.getAttribute('mesid');
    if (mesid) {
        const mes = ctx?.chat?.[Number(mesid)];
        if (mes) return resolveFromMessage(mes, ctx);
    }

    const charEl = img.closest('[data-chid]');
    if (charEl) {
        const character = ctx?.characters?.[Number(charEl.getAttribute('data-chid'))];
        if (character?.avatar && character.avatar !== 'none') return { avatarId: character.avatar, isUser: false, via: 'list' };
    }

    const personaEl = img.closest('.avatar-container[data-avatar-id], .avatar[data-avatar-id]');
    if (personaEl && personaEl.closest('#user_avatar_block')) {
        return { avatarId: personaEl.getAttribute('data-avatar-id'), isUser: true, via: 'persona list' };
    }

    const parsed = parseAvatarUrl(img.getAttribute('src'), { validate: true });
    return parsed ? { ...parsed, via: 'src' } : null;
}

// 主题名以酒馆设置为准：别的插件若也放了 id="themes" 的元素，getElementById 会拿到它的值
function getCurrentTheme() {
    const theme = getStContext()?.powerUserSettings?.theme;
    if (typeof theme === 'string' && theme) return theme;
    const themeSelect = document.getElementById('themes');
    return themeSelect ? themeSelect.value : 'default';
}

function getBinding(theme, avatarId) {
    return extension_settings.avatarThemeBindings?.[theme]?.[avatarId] || null;
}

// 每个 persona 有自己的用户图库（不含未分配区）
function getUserGallery(personaId) {
    const galleries = extension_settings.userGalleryByPersona;
    if (!galleries[personaId]) galleries[personaId] = [];
    return galleries[personaId];
}

function getGalleryList(isUser, avatarId) {
    if (isUser) return getUserGallery(avatarId);
    if (!extension_settings.charGalleryImages[avatarId]) extension_settings.charGalleryImages[avatarId] = [];
    return extension_settings.charGalleryImages[avatarId];
}

function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// ======================== user 头像轮替 ========================
// 轮替改的是“当前主题下这个 persona 绑哪张图”，所以画面上这个 persona 的头像会一起换。
// 原图在轮替池里记作 personaId 本身：轮到它就是解除绑定。

const ROTATION_DEFAULT_EVERY = 3;

function getRotation(personaId) {
    const all = extension_settings.userAvatarRotation;
    if (!all[personaId]) all[personaId] = { enabled: false, all: true, pool: [], every: ROTATION_DEFAULT_EVERY, count: 0 };
    return all[personaId];
}

// 可以勾进轮替的图：原图 + 这个 persona 自己图库里的图
function getRotationCandidates(personaId) {
    return [personaId, ...getUserGallery(personaId)];
}

// 实际参与轮替的图；勾过但已不在图库里的图不算
function getRotationPool(personaId, rotation) {
    const candidates = getRotationCandidates(personaId);
    return rotation.all ? candidates : candidates.filter((key) => rotation.pool.includes(key));
}

// 随机换一张，不会和现在显示的那张相同
function rotateUserAvatar(personaId, rotation) {
    const theme = getCurrentTheme();
    const current = getBinding(theme, personaId) || personaId;
    const choices = getRotationPool(personaId, rotation).filter((key) => key !== current);
    if (choices.length === 0) return;
    const next = choices[Math.floor(Math.random() * choices.length)];
    if (!extension_settings.avatarThemeBindings[theme]) extension_settings.avatarThemeBindings[theme] = {};
    if (next === personaId) delete extension_settings.avatarThemeBindings[theme][personaId];
    else extension_settings.avatarThemeBindings[theme][personaId] = next;
    refreshAvatarOverrides();
}

// user 每发一条消息计一次数，到 N 条就换；/comment 之类发出的系统、角色消息不算
function onMessageSent(messageId) {
    const ctx = getStContext();
    const mes = ctx?.chat?.[Number(messageId)];
    if (!mes?.is_user || mes.is_system) return;
    const personaId = resolveFromMessage(mes, ctx)?.avatarId;
    const rotation = personaId ? extension_settings.userAvatarRotation[personaId] : null;
    if (!rotation?.enabled) return;
    const every = Math.max(1, Math.floor(Number(rotation.every)) || ROTATION_DEFAULT_EVERY);
    rotation.count = (Number(rotation.count) || 0) + 1;
    if (rotation.count >= every) {
        rotation.count = 0;
        rotateUserAvatar(personaId, rotation);
    }
    saveSettingsDebounced();
}

// ======================== 文件名 & CSS 工具 ========================

// 文件名只保留各国文字、数字、下划线和连字号，避免 # % 等字符弄坏图片网址
function safeFilePart(text, fallback, maxLength = 32) {
    const cleaned = String(text ?? '').normalize('NFC').replace(/[^\p{L}\p{M}\p{N}_-]/gu, '');
    return Array.from(cleaned).slice(0, maxLength).join('') || fallback;
}

// 短哈希，让清洗后同名的头像各自拿到不同的剪裁文件
function shortHash(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
}

// 放进 CSS 双引号字符串之前转义
function cssString(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ');
}


// ======================== 后端文件操作 ========================

// 酒馆后端允许的图片扩展名
const UPLOAD_FORMATS = { png: 'png', jpeg: 'jpg', jpg: 'jpg', webp: 'webp', gif: 'gif', bmp: 'bmp' };

// 按 data URL 的实际类型决定扩展名（剪裁结果是 JPEG，不能存成 .png）
function toUploadPayload(base64Data) {
    const match = /^data:image\/([\w.+-]+);base64,/i.exec(base64Data);
    const format = (match && UPLOAD_FORMATS[match[1].toLowerCase()]) || 'png';
    return { image: base64Data.replace(/^data:[^;,]*;base64,/, ''), format };
}

async function uploadToBackend(base64Data, prefix = "image") {
    const randomSuffix = Math.random().toString(36).substring(2, 8);
    const filename = `${prefix}_${randomSuffix}`;

    const requestBody = {
        ...toUploadPayload(base64Data),
        ch_name: '', // 保存至默认的 user/images 实体文件夹中
        filename: filename
    };

    try {
        const response = await fetch('/api/images/upload', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(requestBody)
        });
        if (response.ok) {
            const data = await response.json();
            return data.path;
        }
    } catch(e) {
        console.error('Upload to backend failed', e);
    }
    return null;
}

async function uploadToBackendExact(base64Data, exactFilename) {
    const requestBody = {
        ...toUploadPayload(base64Data),
        ch_name: '',
        filename: exactFilename
    };
    try {
        const response = await fetch('/api/images/upload', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(requestBody)
        });
        if (response.ok) {
            const data = await response.json();
            return data.path; 
        }
    } catch(e) {
        console.error('Upload exact crop to backend failed', e);
    }
    return null;
}

async function deleteFromBackend(path) {
    try {
        const cleanPath = path.split('?')[0];
        await fetch('/api/images/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ path: cleanPath })
        });
    } catch (e) {
        console.error('Delete from backend failed', e);
    }
}

async function getBase64FromUrl(url) {
    if (url.startsWith('data:image')) return url;
    try {
        // 增加时间戳防止浏览器严格缓存导致读取失败
        const fetchUrl = url.includes('?') ? url : `${url}?t=${Date.now()}`;
        const data = await fetch(fetchUrl);
        if (!data.ok) throw new Error(`HTTP 状态码: ${data.status}`);
        const blob = await data.blob();
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = () => reject(new Error('FileReader 读取 Blob 失败'));
            reader.readAsDataURL(blob); 
        });
    } catch (error) {
        console.error("图片转Base64失败: ", error);
        throw error; // 向外抛出以便精准捕获
    }
}

async function resizeImageToBase64(file) {
    return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = (e) => {
            const img = new Image();
            img.onload = () => {
                const canvas = document.createElement('canvas');
                const MAX_SIZE = 800; 
                let width = img.width;
                let height = img.height;
                if (width > height && width > MAX_SIZE) {
                    height *= MAX_SIZE / width;
                    width = MAX_SIZE;
                } else if (height > MAX_SIZE) {
                    width *= MAX_SIZE / height;
                    height = MAX_SIZE;
                }
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, width, height);
                resolve(canvas.toDataURL('image/jpeg', 0.85)); 
            };
            img.src = e.target.result;
        };
        reader.readAsDataURL(file);
    });
}

// ======================== 覆盖引擎 & 插件状态管理 ========================

// 会被覆盖的头像图
const AVATAR_IMG_SELECTOR = '.avatar img, img#avatar_load_preview, .zoomed_avatar img';

// 当前主题下这个头像要显示的图：剪裁图 > 绑定的图库图；没有替换就返回 null
function getDisplayPath(avatarId, theme = getCurrentTheme()) {
    const baseImageKey = extension_settings.avatarThemeBindings?.[theme]?.[avatarId] || avatarId;
    const displayPath = extension_settings.avatarThemeCrops?.[theme]?.[avatarId]?.[baseImageKey] || baseImageKey;
    return displayPath && displayPath !== avatarId ? displayPath : null;
}

// 覆盖写在元素自己的 style 上并加 !important：主题或角色卡用再高优先级的 CSS 规则也压不过它
function applyAvatarOverride(img) {
    // 酒馆的模板（新消息都从 #message_template 复制）不能动，否则覆盖会被复制进每条新消息
    if (img.closest('.template_element')) return;
    const identity = resolveAvatar(img);
    const displayPath = identity ? getDisplayPath(identity.avatarId) : null;

    if (identity) img.dataset.acrAvatarId = identity.avatarId;
    else delete img.dataset.acrAvatarId;

    if (displayPath) {
        const value = `url("${cssString(displayPath)}")`;
        if (img.style.getPropertyValue('content') !== value || img.style.getPropertyPriority('content') !== 'important') {
            img.style.setProperty('content', value, 'important');
            img.style.setProperty('object-fit', 'cover', 'important');
        }
        img.dataset.acrApplied = '1';
    } else if (img.dataset.acrApplied) {
        img.style.removeProperty('content');
        img.style.removeProperty('object-fit');
        delete img.dataset.acrApplied;
    }
}

// 角色卡脚本、美化在新楼层渲染后改写头像的 style 会把覆盖冲掉：发现被改就抢回来。
// 对方若也在抢同一个属性，每张图 2 秒内最多抢 20 次，避免两边无限来回卡住页面
// 被限流时排一次补写：对方停手后（例如串流结束）最后一次改写不会留在画面上
const REAPPLY_WINDOW_MS = 2000;
const REAPPLY_LIMIT = 20;
const reapplyTimes = new WeakMap();
const trailingReapply = new WeakMap();

function reapplyAfterStyleChange(img) {
    const now = Date.now();
    const recent = (reapplyTimes.get(img) || []).filter((t) => now - t < REAPPLY_WINDOW_MS);
    if (recent.length >= REAPPLY_LIMIT) {
        if (!trailingReapply.has(img)) {
            img.dataset.acrThrottled = String(Number(img.dataset.acrThrottled || 0) + 1);
            trailingReapply.set(img, setTimeout(() => {
                trailingReapply.delete(img);
                if (img.isConnected) reapplyAfterStyleChange(img);
            }, REAPPLY_WINDOW_MS - (now - recent[0]) + 50));
        }
        return;
    }
    const before = `${img.style.getPropertyValue('content')}|${img.style.getPropertyPriority('content')}`;
    applyAvatarOverride(img);
    const after = `${img.style.getPropertyValue('content')}|${img.style.getPropertyPriority('content')}`;
    if (before !== after) {
        recent.push(now);
        reapplyTimes.set(img, recent);
        img.dataset.acrReapplied = String(Number(img.dataset.acrReapplied || 0) + 1);
    }
}

// 一张图出错不能让同一批的其他头像跟着不套用
function safeApply(img) {
    try {
        applyAvatarOverride(img);
    } catch (e) {
        console.error('[Avatar Gallery & Cropper] 套用头像覆盖失败', img, e);
    }
}

function applyAvatarOverridesIn(root) {
    if (!(root instanceof Element)) return;
    if (root.matches(AVATAR_IMG_SELECTOR)) safeApply(/** @type {HTMLImageElement} */ (root));
    root.querySelectorAll(AVATAR_IMG_SELECTOR).forEach((img) => safeApply(/** @type {HTMLImageElement} */ (img)));
}

// 原始头像网址载入失败时，酒馆会把整个 img 换成“缺头像”图标，覆盖也跟着没了。
// 已经套了覆盖的头像根本用不到原图，所以在捕获阶段拦下这次 error，不让酒馆移除它
function keepOverriddenAvatarOnError(e) {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.dataset.acrApplied || !img.matches(AVATAR_IMG_SELECTOR)) return;
    e.stopImmediatePropagation();
    img.dataset.acrSrcError = '1';
}

// 绑定、剪裁或主题变动后，把页面上所有头像重新套一遍
function refreshAvatarOverrides() {
    applyAvatarOverridesIn(document.body);
}

function updatePluginState() {
    const isBtnVisible = !!extension_settings.avatarGalleryBtnVisible;
    refreshAvatarOverrides();
    
    // 动态控制聊天消息按钮的显示与隐藏
    let btnVisibilityStyle = document.getElementById('st-avatar-btn-visibility');
    if (!btnVisibilityStyle) {
        btnVisibilityStyle = document.createElement('style');
        btnVisibilityStyle.id = 'st-avatar-btn-visibility';
        document.head.appendChild(btnVisibilityStyle);
    }
    
    if (isBtnVisible) {
        btnVisibilityStyle.textContent = ''; // 允许显示
        document.querySelectorAll('.mes').forEach(injectChatButton);
    } else {
        btnVisibilityStyle.textContent = '.st-trigger-zoom-btn { display: none !important; }'; // 强制隐藏
    }
}

// ======================== 删除及清理绑定 ========================

async function deleteImages(pathsToDelete, avatarId, isUser) {
    const doomed = new Set(pathsToDelete);
    const keep = (p) => !doomed.has(p);
    if (isUser) {
        extension_settings.userGalleryByPersona[avatarId] = getUserGallery(avatarId).filter(keep);
        extension_settings.userGalleryUnassigned = extension_settings.userGalleryUnassigned.filter(keep);
        for (const rotation of Object.values(extension_settings.userAvatarRotation)) {
            if (Array.isArray(rotation?.pool)) rotation.pool = rotation.pool.filter(keep);
        }
    } else {
        extension_settings.charGalleryImages[avatarId] = getGalleryList(false, avatarId).filter(keep);
    }

    // 未分配区的旧图可能同时被好几个 persona 绑着，所以每个头像的绑定和剪裁都要清
    if (extension_settings.avatarThemeBindings) {
        for (const theme in extension_settings.avatarThemeBindings) {
            const bindings = extension_settings.avatarThemeBindings[theme];
            for (const id in bindings) {
                if (doomed.has(bindings[id])) delete bindings[id];
            }
        }
    }
    if (extension_settings.avatarThemeCrops) {
        for (const theme in extension_settings.avatarThemeCrops) {
            for (const id in extension_settings.avatarThemeCrops[theme]) {
                const crops = extension_settings.avatarThemeCrops[theme][id];
                for (const deletedPath of doomed) {
                    if (crops?.[deletedPath]) {
                        deleteFromBackend(crops[deletedPath]);
                        delete crops[deletedPath];
                    }
                }
            }
        }
    }

    for (const path of pathsToDelete) {
        await deleteFromBackend(path);
    }

    saveSettingsDebounced();
    refreshAvatarOverrides();
}

// ======================== 图库面板 ========================

async function openGallery(isUser, avatarId, zoomedDiv) {
    getGalleryList(isUser, avatarId);

    const personaName = isUser ? getStContext()?.powerUserSettings?.personas?.[avatarId] : null;
    const title = isUser ? `用户图库${personaName ? ` · ${escapeHtml(personaName)}` : ''}` : '角色图库';

    const html = `
        <div id="st-alt-avatar-panel">
            <div style="display:flex; justify-content:space-between; align-items:center; border-bottom: 1px solid var(--SmartThemeBodyColor, #555); padding-bottom: 10px;">
                <h3 style="margin: 0;">${title}</h3>
                <div style="display:flex; gap:10px; align-items:center;">
                    ${!isUser ? `<div class="menu_button menu_button_icon margin0" id="btn-alt-import" title="导入"><i class="fa-solid fa-file-import"></i></div>
                                 <div class="menu_button menu_button_icon margin0" id="btn-alt-export" title="导出"><i class="fa-solid fa-file-export"></i></div>` : ''}
                    ${isUser ? `<div class="menu_button menu_button_icon margin0" id="btn-alt-rotate" title="头像轮替"><i class="fa-solid fa-shuffle"></i></div>` : ''}
                    <div class="menu_button menu_button_icon margin0" id="btn-alt-upload" title="上传图片"><i class="fa-solid fa-upload"></i></div>
                    <div class="menu_button menu_button_icon margin0" id="btn-alt-manage" title="管理图库"><i class="fa-solid fa-trash-can"></i></div>
                    <div class="menu_button menu_button_icon margin0" id="btn-alt-diag" title="头像诊断信息"><i class="fa-solid fa-stethoscope"></i></div>
                    <div class="menu_button margin0" id="btn-alt-delete-confirm"><i class="fa-solid fa-trash-can"></i> <span>点击删除</span></div>
                </div>
            </div>
            ${isUser ? `<div id="st-alt-rotation-bar" style="display:none;">
                <label class="checkbox_label"><input type="checkbox" id="st-rot-enabled"><span>启用轮替</span></label>
                <label class="checkbox_label"><input type="checkbox" id="st-rot-all"><span>全部轮换</span></label>
                <label class="st-rot-every"><span>每发</span><input type="number" id="st-rot-every" class="text_pole" min="1" step="1"><span>条消息换一次</span></label>
                <div class="st-rot-hint" id="st-rot-hint"></div>
            </div>` : ''}
            <input type="file" id="input-alt-upload" style="display:none;" accept="image/*" multiple>
            <input type="file" id="input-alt-import" style="display:none;" accept=".json">
            <div class="alt-avatar-grid" id="grid-alt-avatars"></div>
            ${isUser ? `<div id="st-alt-unassigned" style="display:none;">
                <div class="st-alt-section-head">
                    <span>未分配的旧图（旧版所有 persona 共用的图库）。点选后认领到这个 persona</span>
                    <div class="menu_button margin0" id="btn-alt-claim"><i class="fa-solid fa-hand-holding"></i> <span>认领</span></div>
                </div>
                <div class="alt-avatar-grid" id="grid-alt-unassigned"></div>
            </div>` : ''}
        </div>
    `;

    const currentBinding = getBinding(getCurrentTheme(), avatarId);
    let tempSelectedPath = currentBinding;
    let isDeleteMode = false;
    let isRotateMode = false;
    let itemsToDelete = new Set();
    const itemsToClaim = new Set();
    const rotation = isUser ? getRotation(avatarId) : null;

    const avatarNamePrefix = safeFilePart(avatarId.split('.')[0].replace(/^\d{13,}-/, ''), 'image');

    setTimeout(() => {
        const grid = document.getElementById('grid-alt-avatars');
        if(!grid) return;

        const btnUpload = document.getElementById('btn-alt-upload');
        const btnManage = document.getElementById('btn-alt-manage');
        const btnDeleteConfirm = document.getElementById('btn-alt-delete-confirm');
        const btnImport = document.getElementById('btn-alt-import');
        const btnExport = document.getElementById('btn-alt-export');
        const inputUpload = document.getElementById('input-alt-upload');
        const inputImport = document.getElementById('input-alt-import');
        const btnDiag = document.getElementById('btn-alt-diag');
        const btnRotate = document.getElementById('btn-alt-rotate');
        const rotationBar = document.getElementById('st-alt-rotation-bar');
        const rotEnabled = /** @type {HTMLInputElement|null} */ (document.getElementById('st-rot-enabled'));
        const rotAll = /** @type {HTMLInputElement|null} */ (document.getElementById('st-rot-all'));
        const rotEvery = /** @type {HTMLInputElement|null} */ (document.getElementById('st-rot-every'));
        const rotHint = document.getElementById('st-rot-hint');
        const unassignedBox = document.getElementById('st-alt-unassigned');
        const unassignedGrid = document.getElementById('grid-alt-unassigned');
        const btnClaim = document.getElementById('btn-alt-claim');
        if (btnDiag) btnDiag.onclick = () => showDiagnostics(zoomedDiv);

        function buildItem(src, extraClass = '') {
            const itemDiv = document.createElement('div');
            itemDiv.className = 'alt-avatar-item' + extraClass;
            const img = document.createElement('img');
            img.src = src;
            itemDiv.appendChild(img);
            return itemDiv;
        }

        function renderGrid() {
            grid.innerHTML = '';
            const pool = rotation && (isRotateMode || rotation.enabled) ? new Set(getRotationPool(avatarId, rotation)) : null;
            const markPool = (el, key) => { if (pool?.has(key)) el.classList.add('in-rotation'); };

            // 强制构造纯净的原图绝对路径，避免因为 DOM src 错乱导致的缩略图破损
            const cleanOriginalSrc = isUser ? `/User Avatars/${encodeURIComponent(avatarId)}` : `/characters/${encodeURIComponent(avatarId)}`;
            const origDiv = buildItem(cleanOriginalSrc, ' original-item' + (!tempSelectedPath ? ' selected' : ''));
            const origImg = origDiv.querySelector('img');
            origImg.title = '解除绑定 (恢复原图)';
            origImg.onerror = () => { origImg.onerror = null; origImg.src = 'img/ai4.png'; };
            markPool(origDiv, avatarId);
            origDiv.onclick = () => {
                if (isRotateMode) togglePool(avatarId);
                else selectAvatar(null);
            };
            grid.appendChild(origDiv);

            getGalleryList(isUser, avatarId).forEach((path) => {
                const itemDiv = buildItem(path, tempSelectedPath === path ? ' selected' : '');
                if (itemsToDelete.has(path)) itemDiv.classList.add('to-delete');
                markPool(itemDiv, path);
                itemDiv.onclick = (e) => {
                    if (isDeleteMode) {
                        e.stopPropagation();
                        toggleMark(itemsToDelete, path, itemDiv, 'to-delete');
                    } else if (isRotateMode) {
                        togglePool(path);
                    } else {
                        selectAvatar(path);
                    }
                };
                grid.appendChild(itemDiv);
            });

            renderUnassigned();
            syncRotationBar();
        }

        // 旧版共用图库留下的图：每个 persona 都看得到，勾选后认领到自己图库
        function renderUnassigned() {
            if (!unassignedBox || !unassignedGrid) return;
            const leftovers = extension_settings.userGalleryUnassigned;
            unassignedBox.style.display = leftovers.length ? '' : 'none';
            unassignedGrid.innerHTML = '';
            leftovers.forEach((path) => {
                const itemDiv = buildItem(path, tempSelectedPath === path ? ' selected' : '');
                if (itemsToDelete.has(path)) itemDiv.classList.add('to-delete');
                if (itemsToClaim.has(path)) itemDiv.classList.add('to-claim');
                itemDiv.onclick = (e) => {
                    if (isDeleteMode) {
                        e.stopPropagation();
                        toggleMark(itemsToDelete, path, itemDiv, 'to-delete');
                    } else if (!isRotateMode) {
                        toggleMark(itemsToClaim, path, itemDiv, 'to-claim');
                    }
                };
                unassignedGrid.appendChild(itemDiv);
            });
            syncClaimButton();
        }

        function syncClaimButton() {
            if (!btnClaim) return;
            btnClaim.classList.toggle('active', itemsToClaim.size > 0);
            btnClaim.querySelector('span').textContent = `认领 ${itemsToClaim.size} 张`;
        }

        function syncRotationBar() {
            if (!rotation || !rotationBar) return;
            rotationBar.style.display = isRotateMode ? '' : 'none';
            rotEnabled.checked = !!rotation.enabled;
            rotAll.checked = !!rotation.all;
            if (document.activeElement !== rotEvery) rotEvery.value = String(rotation.every);
            const count = getRotationPool(avatarId, rotation).length;
            let hint = rotation.all
                ? `原图和图库里的图都会轮到（共 ${count} 张）。点图片可改成只轮其中几张。`
                : `点图片勾选要轮的图，原图也可以勾。已勾 ${count} 张。`;
            if (count < 2) hint += '至少要两张才轮得起来。';
            rotHint.textContent = hint;
            btnRotate?.classList.toggle('st-rot-on', !!rotation.enabled);
        }

        // 取消“全部轮换”时，从画面上看到的“全部都勾上”开始减
        function leaveAllMode() {
            if (!rotation.all) return;
            rotation.all = false;
            rotation.pool = getRotationCandidates(avatarId);
        }

        function togglePool(key) {
            leaveAllMode();
            const candidates = getRotationCandidates(avatarId);
            rotation.pool = rotation.pool.filter((k) => candidates.includes(k));
            const index = rotation.pool.indexOf(key);
            if (index >= 0) rotation.pool.splice(index, 1);
            else rotation.pool.push(key);
            saveSettingsDebounced();
            renderGrid();
        }

        if (rotation && rotationBar) {
            rotEnabled.onchange = () => {
                rotation.enabled = rotEnabled.checked;
                rotation.count = 0;
                saveSettingsDebounced();
                renderGrid();
            };
            rotAll.onchange = () => {
                if (rotAll.checked) rotation.all = true;
                else leaveAllMode();
                saveSettingsDebounced();
                renderGrid();
            };
            rotEvery.onchange = () => {
                const value = Math.floor(Number(rotEvery.value));
                rotation.every = value >= 1 ? value : ROTATION_DEFAULT_EVERY;
                rotEvery.value = String(rotation.every);
                saveSettingsDebounced();
            };
        }

        function selectAvatar(path) {
            if (isDeleteMode) return;
            tempSelectedPath = path;
            renderGrid();
        }

        function toggleMark(set, path, element, className) {
            if (set.has(path)) {
                set.delete(path);
                element.classList.remove(className);
            } else {
                set.add(path);
                element.classList.add(className);
            }
            syncClaimButton();
        }

        // 删除模式与轮替模式互斥，按当前模式决定头部按钮
        function syncHeader() {
            const normal = !isDeleteMode && !isRotateMode;
            btnUpload.style.display = normal ? 'flex' : 'none';
            if (btnImport) btnImport.style.display = normal ? 'flex' : 'none';
            if (btnExport) btnExport.style.display = normal ? 'flex' : 'none';
            btnManage.style.display = isRotateMode ? 'none' : 'flex';
            btnManage.innerHTML = isDeleteMode ? '<i class="fa-solid fa-xmark"></i>' : '<i class="fa-solid fa-trash-can"></i>';
            btnManage.title = isDeleteMode ? '退出管理' : '管理图库';
            if (btnRotate) {
                btnRotate.style.display = isDeleteMode ? 'none' : 'flex';
                btnRotate.innerHTML = isRotateMode ? '<i class="fa-solid fa-check"></i>' : '<i class="fa-solid fa-shuffle"></i>';
                btnRotate.title = isRotateMode ? '完成' : '头像轮替';
            }
            btnDeleteConfirm.classList.toggle('active', isDeleteMode);
            grid.classList.toggle('delete-mode', isDeleteMode);
        }

        btnManage.onclick = () => {
            isDeleteMode = !isDeleteMode;
            itemsToDelete.clear();
            itemsToClaim.clear();
            syncHeader();
            renderGrid();
        };

        if (btnRotate) {
            btnRotate.onclick = () => {
                isRotateMode = !isRotateMode;
                itemsToClaim.clear();
                syncHeader();
                renderGrid();
            };
        }

        if (btnClaim) {
            btnClaim.onclick = () => {
                if (itemsToClaim.size === 0) return;
                const claimed = extension_settings.userGalleryUnassigned.filter((p) => itemsToClaim.has(p));
                extension_settings.userGalleryUnassigned = extension_settings.userGalleryUnassigned.filter((p) => !itemsToClaim.has(p));
                const own = getUserGallery(avatarId);
                claimed.forEach((p) => { if (!own.includes(p)) own.push(p); });
                itemsToClaim.clear();
                saveSettingsDebounced();
                renderGrid();
                toastr.success(`已认领 ${claimed.length} 张图片`);
            };
        }

        btnDeleteConfirm.onclick = async () => {
            if (itemsToDelete.size === 0) return btnManage.click();

            const confirm = await callGenericPopup(`是否确认删除选中的 ${itemsToDelete.size} 张图片？相关绑定将被清空。`, POPUP_TYPE.CONFIRM, '', { okButton: '确认', cancelButton: '取消' });
            if (confirm !== POPUP_RESULT.AFFIRMATIVE) return;

            if (itemsToDelete.has(tempSelectedPath)) tempSelectedPath = null;

            await deleteImages(Array.from(itemsToDelete), avatarId, isUser);
            btnManage.click(); 
            toastr.success('已删除图片');
        };
        
        btnUpload.onclick = () => inputUpload.click();
        inputUpload.onchange = async (e) => {
            const files = e.target.files;
            if (!files || files.length === 0) return;
            toastr.info(`正在处理 ${files.length} 张图片`);
            
            let count = 0;
            for(let i = 0; i < files.length; i++) {
                const b64 = await resizeImageToBase64(files[i]);
                const path = await uploadToBackend(b64, avatarNamePrefix);
                if (path) {
                    getGalleryList(isUser, avatarId).push(path);
                    count++;
                }
            }
            
            saveSettingsDebounced();
            renderGrid();
            inputUpload.value = ''; 
            toastr.success(`已上传 ${count} 张图片`);
        };

        if (btnExport) {
            btnExport.onclick = async () => {
                const images = extension_settings.charGalleryImages[avatarId] || [];
                if (images.length === 0) return toastr.warning('角色图库为空，请先上传图片');
                toastr.info('正在获取图片，请稍候...');
                const exportData = [];
                for (const path of images) {
                    try { exportData.push(await getBase64FromUrl(path)); } catch(e) {}
                }
                const blob = new Blob([JSON.stringify(exportData)], {type: "application/json"});
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `替换卡面-${avatarNamePrefix}.json`;
                a.click();
                URL.revokeObjectURL(url);
                toastr.success('已导出角色图库');
            };
        }

        if (btnImport) {
            btnImport.onclick = () => inputImport.click();
            inputImport.onchange = (e) => {
                const file = e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = async (ev) => {
                    try {
                        const data = JSON.parse(ev.target.result);
                        if (!Array.isArray(data)) throw new Error("Format Err");
                        toastr.info(`正在导入 ${data.length} 张图片`);
                        let count = 0;
                        for (const b64 of data) {
                            const path = await uploadToBackend(b64, avatarNamePrefix);
                            if (path) {
                                getGalleryList(false, avatarId).push(path);
                                count++;
                            }
                        }
                        saveSettingsDebounced();
                        renderGrid();
                        toastr.success(`已上传 ${count} 张图片`);
                    } catch (err) {
                        toastr.error('导入失败，文件格式不正确');
                    }
                    inputImport.value = '';
                };
                reader.readAsText(file);
            };
        }
        
        renderGrid();
    }, 100);

    const result = await callGenericPopup(html, POPUP_TYPE.CONFIRM, '', { wide: true, large: true, okButton: '选择此图片', cancelButton: '取消' });
    
    if (result === POPUP_RESULT.AFFIRMATIVE) {
        if (tempSelectedPath !== currentBinding) {
            const theme = getCurrentTheme();
            if (!extension_settings.avatarThemeBindings) extension_settings.avatarThemeBindings = {};
            if (!extension_settings.avatarThemeBindings[theme]) extension_settings.avatarThemeBindings[theme] = {};
            
            if (tempSelectedPath === null) {
                delete extension_settings.avatarThemeBindings[theme][avatarId];
                toastr.success('已恢复原图并解除绑定');
            } else {
                extension_settings.avatarThemeBindings[theme][avatarId] = tempSelectedPath;
                toastr.success('已应用并绑定至当前主题');
            }

            saveSettingsDebounced();
            refreshAvatarOverrides();
            
            const closeBtn = zoomedDiv.querySelector('.dragClose');
            if (closeBtn) closeBtn.click();
        }
    }
}

// ======================== 注入增强控制栏及聊天按钮 ========================

async function triggerNativeCropPopup(avatarId, isUser, zoomedDiv) {
    const theme = getCurrentTheme();
    const baseImageKey = extension_settings.avatarThemeBindings?.[theme]?.[avatarId] || avatarId;
    let sourcePath = extension_settings.avatarThemeBindings?.[theme]?.[avatarId];

    // 彻底解决路径错乱引发的 404 报错：如果裁切的是原图，放弃并无视 DOM 里任何乱七八糟的 src，强制转换为标准规范相对路径
    if (!sourcePath) {
        sourcePath = isUser ? `/User Avatars/${encodeURIComponent(avatarId)}` : `/characters/${encodeURIComponent(avatarId)}`;
    } else if (!sourcePath.startsWith('/') && !sourcePath.startsWith('http') && !sourcePath.startsWith('data:')) {
        sourcePath = '/' + sourcePath; // 为相对的内部裁切路径补齐斜杠
    }

    let base64Original;
    try {
        base64Original = await getBase64FromUrl(sourcePath);
    } catch (e) {
        toastr.error(`<b>获取原图数据失败！无法裁剪。</b><br/>路径: <i>${sourcePath}</i><br/>原因: ${e.message}<br/>建议: 该头像原文件可能已丢失或损坏，请尝试从图库重新上传。`, '插件报错提示', {timeOut: 8000, escapeHtml: false});
        return;
    }

    // 直接持有弹窗实例，裁剪框建好（ready）后改为拖动图片、滚轮缩放放慢
    const cropPopup = new Popup('', POPUP_TYPE.CROP, '', { cropAspect: 0, cropImage: base64Original });
    const cropImage = cropPopup.cropImage;
    const tuneCropper = () => {
        const cropper = cropImage?.cropper;
        if (!cropper?.ready) return false;
        cropper.setDragMode('move');
        cropper.options.wheelZoomRatio = 0.05;
        return true;
    };
    if (cropImage && !tuneCropper()) cropImage.addEventListener('ready', tuneCropper, { once: true });

    const croppedImageBase64 = await cropPopup.show();

    if (croppedImageBase64) {
        let cleanSrc = sourcePath.split('?')[0];
        let filenameWithExt = cleanSrc.split('/').pop();
        const baseImageName = safeFilePart(decodeURIComponent(filenameWithExt).replace(/\.[^/.]+$/, ""), 'avatar');
        const safeThemeName = safeFilePart(theme, 'theme', 24);
        // 哈希按 主题+头像+底图 计算：同一个剪裁位重复剪裁沿用同名文件，不同头像不会撞名
        const exactFilename = `${baseImageName}_${safeThemeName}_${shortHash(`${theme}\n${avatarId}\n${baseImageKey}`)}`;

        if (!extension_settings.avatarThemeCrops) extension_settings.avatarThemeCrops = {};
        if (!extension_settings.avatarThemeCrops[theme]) extension_settings.avatarThemeCrops[theme] = {};
        if (!extension_settings.avatarThemeCrops[theme][avatarId]) extension_settings.avatarThemeCrops[theme][avatarId] = {};

        if (extension_settings.avatarThemeCrops[theme][avatarId][baseImageKey]) {
            await deleteFromBackend(extension_settings.avatarThemeCrops[theme][avatarId][baseImageKey]);
        }

        const path = await uploadToBackendExact(croppedImageBase64, exactFilename);
        if (!path) return toastr.error('无法保存图片');

        const cacheBusterPath = `${path}?t=${Date.now()}`;
        extension_settings.avatarThemeCrops[theme][avatarId][baseImageKey] = cacheBusterPath;
        
        saveSettingsDebounced();
        refreshAvatarOverrides(); 
        toastr.success('已应用并绑定至当前主题');

        const closeBtn = zoomedDiv.querySelector('.dragClose');
        if (closeBtn) closeBtn.click();
    }
}

function injectChatButton(mesNode) {
    const btnContainer = mesNode.querySelector('.mes_buttons');
    if (!btnContainer || btnContainer.querySelector('.st-trigger-zoom-btn')) return;

    // 创建一个伪装成原生消息按钮的快捷图标
    const btn = document.createElement('div');
    btn.className = 'mes_button st-trigger-zoom-btn fa-solid fa-image-portrait';
    btn.title = '管理头像图库';
    
    // 使用 insertBefore 将按钮固定放在最前面，使其不会被隐藏折叠
    btnContainer.insertBefore(btn, btnContainer.firstChild);
}

// ======================== 放大头像的身份 ========================

// 点聊天头像时（捕获阶段，早于酒馆打开放大窗）先记下它属于谁
let pendingZoom = null;

function rememberZoomSource(img) {
    pendingZoom = { img, identity: resolveAvatar(img), at: Date.now() };
}

// 放大窗出现时，把刚才记下的身份挂到它身上；酒馆拼出的放大图网址不可信（可能是 /characters/4）
function adoptZoomIdentity(zoomedDiv) {
    if (zoomedDiv.dataset.acrAvatarId || zoomSourceImages.has(zoomedDiv)) return;
    const pending = pendingZoom;
    pendingZoom = null;
    if (!pending || Date.now() - pending.at > 3000) return;
    zoomSourceImages.set(zoomedDiv, pending.img);
    if (pending.identity) {
        zoomedDiv.dataset.acrAvatarId = pending.identity.avatarId;
        zoomedDiv.dataset.acrIsUser = String(pending.identity.isUser);
        zoomedDiv.dataset.acrVia = pending.identity.via;
    }
}

// ======================== 诊断信息 ========================

function shortenDataUrls(text) {
    return String(text ?? '').replace(/data:[^"')\s]{60,}/g, (m) => `${m.slice(0, 40)}…(${m.length} chars)`);
}

async function collectDiagnostics(zoomedDiv) {
    const ctx = getStContext();
    const theme = getCurrentTheme();
    const identity = zoomedDiv ? resolveAvatar(zoomedDiv.querySelector('img')) : null;
    const sourceImg = zoomedDiv ? zoomSourceImages.get(zoomedDiv) : null;
    const mesEl = sourceImg?.closest('.mes');
    const mesid = mesEl?.getAttribute('mesid');
    const mes = mesid != null ? ctx?.chat?.[Number(mesid)] : null;
    const avatarEl = sourceImg?.closest('.avatar');
    const wrapperEl = sourceImg?.closest('.mesAvatarWrapper');
    const imgStyle = sourceImg ? getComputedStyle(sourceImg) : null;

    let stVersion = '';
    try {
        const response = await fetch('/version');
        const data = await response.json();
        stVersion = [data.pkgVersion, data.gitBranch, data.gitRevision].filter(Boolean).join(' ');
    } catch (e) {
        stVersion = `获取失败: ${e.message}`;
    }

    // 聊天里同一条消息现在的头像（点击后可能已被别的插件换掉）
    const liveImg = mesid != null ? document.querySelector(`#chat .mes[mesid="${mesid}"] .avatar img`) : null;
    let topElement = null;
    const probe = liveImg || sourceImg;
    if (probe?.isConnected) {
        const rect = probe.getBoundingClientRect();
        const el = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        topElement = el ? shortenDataUrls(el.outerHTML.slice(0, 300)) : 'none (avatar not on screen)';
    }

    const avatarId = identity?.avatarId;
    return {
        extension: EXTENSION_VERSION,
        sillyTavern: stVersion,
        theme,
        themeSelect: /** @type {HTMLSelectElement|null} */ (document.getElementById('themes'))?.value ?? null,
        themeSelectCount: document.querySelectorAll('[id="themes"]').length,
        thirdPartyExtensions: extensionNames.filter((name) => name.startsWith('third-party/')).map((name) => {
            const short = name.slice('third-party/'.length);
            return extension_settings.disabledExtensions?.includes(name) ? `${short} (disabled)` : short;
        }),
        resolved: identity,
        binding: avatarId ? extension_settings.avatarThemeBindings?.[theme]?.[avatarId] ?? null : null,
        crop: avatarId ? extension_settings.avatarThemeCrops?.[theme]?.[avatarId] ?? null : null,
        displayPath: avatarId ? getDisplayPath(avatarId, theme) : null,
        chatContext: {
            characterId: ctx?.characterId ?? null,
            groupId: ctx?.groupId ?? null,
            characterAvatar: ctx?.characters?.[ctx?.characterId]?.avatar ?? null,
        },
        message: mes ? {
            mesid,
            name: mes.name,
            is_user: mes.is_user,
            is_system: mes.is_system,
            force_avatar: shortenDataUrls(mes.force_avatar),
            original_avatar: mes.original_avatar ?? null,
        } : null,
        chatImg: sourceImg ? {
            src: shortenDataUrls(sourceImg.getAttribute('src')),
            currentSrc: shortenDataUrls(sourceImg.currentSrc),
            inlineStyle: shortenDataUrls(sourceImg.getAttribute('style')),
            computedContent: shortenDataUrls(imgStyle.content),
            display: `${imgStyle.display} / ${imgStyle.visibility} / opacity ${imgStyle.opacity}`,
            reapplied: Number(sourceImg.dataset.acrReapplied || 0),
            throttled: Number(sourceImg.dataset.acrThrottled || 0),
            overrideApplied: !!sourceImg.dataset.acrApplied,
            srcError: !!sourceImg.dataset.acrSrcError,
            stillInPage: sourceImg.isConnected,
            size: `${sourceImg.clientWidth}x${sourceImg.clientHeight}`,
        } : null,
        liveImg: liveImg && liveImg !== sourceImg ? {
            src: shortenDataUrls(liveImg.getAttribute('src')),
            inlineStyle: shortenDataUrls(liveImg.getAttribute('style')),
            overrideApplied: !!liveImg.dataset.acrApplied,
        } : null,
        missingAvatarIcon: mesid != null ? !!document.querySelector(`#chat .mes[mesid="${mesid}"] .missing-avatar`) : null,
        topElementAtAvatar: topElement,
        avatarBackground: avatarEl ? shortenDataUrls(getComputedStyle(avatarEl).backgroundImage) : null,
        avatarBefore: avatarEl ? shortenDataUrls(`${getComputedStyle(avatarEl, '::before').content} | ${getComputedStyle(avatarEl, '::before').backgroundImage}`) : null,
        avatarAfter: avatarEl ? shortenDataUrls(`${getComputedStyle(avatarEl, '::after').content} | ${getComputedStyle(avatarEl, '::after').backgroundImage}`) : null,
        wrapperBackground: wrapperEl ? shortenDataUrls(getComputedStyle(wrapperEl).backgroundImage) : null,
        zoomImgSrc: shortenDataUrls(zoomedDiv?.querySelector('img')?.getAttribute('src')),
        wrapperHtml: wrapperEl ? shortenDataUrls(wrapperEl.outerHTML).slice(0, 1500) : null,
        userAgent: navigator.userAgent,
    };
}

async function showDiagnostics(zoomedDiv) {
    const text = JSON.stringify(await collectDiagnostics(zoomedDiv), null, 2);
    const html = `
        <div style="text-align:left;">
            <h3 style="margin:0 0 8px;">头像诊断信息</h3>
            <div style="opacity:.8; margin-bottom:8px;">截图或复制下面的内容发给开发者</div>
            <textarea id="st-acr-diag-text" class="text_pole" readonly rows="18" style="width:100%; font-family:monospace; font-size:12px; white-space:pre;"></textarea>
            <div class="menu_button menu_button_icon" id="st-acr-diag-copy" style="width:fit-content; margin-top:8px;"><i class="fa-solid fa-copy"></i> <span>复制</span></div>
        </div>
    `;
    setTimeout(() => {
        const area = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('st-acr-diag-text'));
        if (area) area.value = text;
        document.getElementById('st-acr-diag-copy')?.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(text);
            } catch {
                area?.select();
                document.execCommand('copy');
            }
            toastr.success('已复制诊断信息');
        });
    }, 50);
    await callGenericPopup(html, POPUP_TYPE.TEXT, '', { wide: true, large: true, okButton: '关闭' });
}

function createDiagButton(zoomedDiv) {
    const diagBtn = document.createElement('div');
    diagBtn.id = 'st-diag-btn';
    diagBtn.className = 'fa-solid fa-stethoscope';
    diagBtn.title = '头像诊断信息';
    diagBtn.onclick = (e) => {
        e.stopPropagation();
        showDiagnostics(zoomedDiv);
    };
    return diagBtn;
}

function injectControlBarButtons(zoomedDiv) {
    if (zoomedDiv.querySelector('.st-avatar-injected-btns')) return;

    const controlBar = zoomedDiv.querySelector('.panelControlBar');
    if (!controlBar) return;

    zoomedDiv.style.removeProperty('height');
    zoomedDiv.style.removeProperty('width');

    const btnContainer = document.createElement('div');
    btnContainer.className = 'st-avatar-injected-btns';

    const img = zoomedDiv.querySelector('img');
    if (!img) return;
    const identity = resolveAvatar(img);
    const closeBtnRef = controlBar.querySelector('.dragClose');

    // 认不出这个头像属于谁（例如系统消息），只给诊断按钮
    if (!identity) {
        btnContainer.appendChild(createDiagButton(zoomedDiv));
        if (closeBtnRef) controlBar.insertBefore(btnContainer, closeBtnRef);
        else controlBar.appendChild(btnContainer);
        return;
    }

    const { avatarId, isUser } = identity;
    const theme = getCurrentTheme();

    const cropBtn = document.createElement('div');
    cropBtn.id = 'st-native-crop-btn';
    cropBtn.className = 'fa-solid fa-crop-simple';
    cropBtn.title = '剪裁头像';
    cropBtn.onclick = async (e) => {
        e.stopPropagation();
        await triggerNativeCropPopup(avatarId, isUser, zoomedDiv);
    };

    const revertBtn = document.createElement('div');
    revertBtn.id = 'st-revert-crop-btn';
    revertBtn.className = 'fa-solid fa-arrow-rotate-left';
    revertBtn.title = '恢复原图 (取消该图片的剪裁)';
    
    const baseImageKey = extension_settings.avatarThemeBindings?.[theme]?.[avatarId] || avatarId;
    if (extension_settings.avatarThemeCrops?.[theme]?.[avatarId]?.[baseImageKey]) {
        revertBtn.style.display = 'flex';
    } else {
        revertBtn.style.display = 'none';
    }

    revertBtn.onclick = async (e) => {
        e.stopPropagation();
        if (extension_settings.avatarThemeCrops?.[theme]?.[avatarId]?.[baseImageKey]) {
            const cropPath = extension_settings.avatarThemeCrops[theme][avatarId][baseImageKey];
            await deleteFromBackend(cropPath);
            delete extension_settings.avatarThemeCrops[theme][avatarId][baseImageKey];
            saveSettingsDebounced();
            refreshAvatarOverrides();
            toastr.success('已恢复原图');
            revertBtn.style.display = 'none';
            
            const closeBtn = zoomedDiv.querySelector('.dragClose');
            if (closeBtn) closeBtn.click();
        }
    };

    const galleryBtn = document.createElement('div');
    galleryBtn.id = 'st-gallery-btn';
    galleryBtn.className = 'fa-solid fa-images';
    galleryBtn.title = isUser ? '用户图库' : '角色图库';
    galleryBtn.onclick = (e) => {
        e.stopPropagation();
        openGallery(isUser, avatarId, zoomedDiv);
    };

    btnContainer.appendChild(revertBtn);
    btnContainer.appendChild(cropBtn);
    btnContainer.appendChild(galleryBtn);

    if (closeBtnRef) controlBar.insertBefore(btnContainer, closeBtnRef);
    else controlBar.appendChild(btnContainer);
}

// ======================== 初始化监听逻辑 ========================

let lastTheme = getCurrentTheme();

// 主题切换保留轮询：/theme 指令和删除主题都会直接改主题，不触发 #themes 的 change 事件
setInterval(() => {
    const currentTheme = getCurrentTheme();
    if (currentTheme !== lastTheme) {
        lastTheme = currentTheme;
        refreshAvatarOverrides();
    }
}, 1000);

// 创建设置界面的控制开关 UI；成功返回 true
function injectSettingsToggle() {
    if (document.getElementById('st-avatar-features-toggle-container')) return true;
    const targetContainer = document.querySelector("#UI-Theme-Block > div.flex-container.flexFlowColumn.flexNoGap > div.flex-container.flexFlowColumn");
    if (!targetContainer) return false;

    const container = document.createElement('div');
    container.id = 'st-avatar-features-toggle-container';
    container.className = 'flex-container alignItemsBaseline';
    const isVisible = !!extension_settings.avatarGalleryBtnVisible;
    container.innerHTML = `
        <span data-i18n="Avatar Gallery Management">头像图库管理：</span>
        <select id="st-avatar-crop-select" class="widthNatural flex1 margin0 text_pole" title="选择是否在聊天消息右上角显示快捷图库按钮">
            <option value="false" ${!isVisible ? 'selected' : ''}>隐藏按钮</option>
            <option value="true" ${isVisible ? 'selected' : ''}>显示按钮</option>
        </select>
    `;
    targetContainer.appendChild(container);
    document.getElementById('st-avatar-crop-select').addEventListener('change', (e) => {
        extension_settings.avatarGalleryBtnVisible = (e.target.value === 'true');
        saveSettingsDebounced();
        updatePluginState();
    });
    return true;
}

jQuery(async () => {
    updatePluginState();

    // 设置面板是静态的，注入一次即可；万一还没渲染就最多重试 30 秒
    if (!injectSettingsToggle()) {
        let tries = 0;
        const injectTimer = setInterval(() => {
            if (injectSettingsToggle() || ++tries >= 30) clearInterval(injectTimer);
        }, 1000);
    }

    // 采用 jQuery 全局事件委托机制绑定图库快捷键的点击事件，彻底无视 ST 频繁重绘销毁 DOM 的行为
    $(document).on('click', '.st-trigger-zoom-btn', function(e) {
        e.stopPropagation();
        // 精准找到与该快捷按钮位于同一个消息区块（.mes）内的头像 img 节点
        const avatarImg = $(this).closest('.mes').find('.mesAvatarWrapper .avatar img');
        if (avatarImg.length) {
            rememberZoomSource(avatarImg[0]);
            // 利用 jQuery 的 trigger 方法安全触发原生点击放大事件，不受 pointer-events 干扰
            avatarImg.trigger('click');
        } else {
            toastr.warning('未能找到此消息的头像元素，请重试');
        }
    });

    // 捕获阶段记下被点的聊天头像属于谁，早于酒馆自己的放大处理
    document.addEventListener('click', (e) => {
        const avatar = e.target instanceof Element ? e.target.closest('.mes .avatar') : null;
        const img = avatar?.querySelector('img');
        if (img) rememberZoomSource(img);
    }, true);

    // 监听原生上传动作，做配置继承清洗
    // 用捕获阶段：这时酒馆自己的 change 处理器还没跑，预览图仍是换图之前那张，不必再常驻轮询记录
    document.addEventListener('change', (e) => {
        if (e.target && e.target.tagName === 'INPUT' && e.target.type === 'file') {
            const id = e.target.id;
            if (['add_avatar_button', 'character_replace_file', 'avatar_upload_file', 'group_avatar_button'].includes(id)) {
                let oldAvatarId = null;
                const previewImg = document.getElementById('avatar_load_preview') || document.querySelector('#group_avatar_preview .avatar img');

                if (previewImg) {
                    const src = previewImg.getAttribute('src');
                    oldAvatarId = parseAvatarUrl(src)?.avatarId ?? null;
                }
                // 预览已是临时图（刚换过一次）时，改读角色编辑表单里记着的头像文件名
                if (!oldAvatarId && (id === 'add_avatar_button' || id === 'character_replace_file')) {
                    oldAvatarId = document.getElementById('avatar_url_pole')?.value || null;
                }

                if (oldAvatarId) {
                    let checkCount = 0;
                    const migrateInterval = setInterval(() => {
                        checkCount++;
                        if (previewImg) {
                            const currentSrc = previewImg.getAttribute('src');
                            if (currentSrc && !currentSrc.startsWith('blob:') && !currentSrc.startsWith('data:')) {
                                const newAvatarId = parseAvatarUrl(currentSrc)?.avatarId;
                                if (newAvatarId && newAvatarId !== oldAvatarId) {
                                    if (extension_settings.charGalleryImages && extension_settings.charGalleryImages[oldAvatarId]) {
                                        extension_settings.charGalleryImages[newAvatarId] = JSON.parse(JSON.stringify(extension_settings.charGalleryImages[oldAvatarId]));
                                        delete extension_settings.charGalleryImages[oldAvatarId];
                                    }
                                    if (extension_settings.avatarThemeBindings) {
                                        for (const t in extension_settings.avatarThemeBindings) {
                                            if (extension_settings.avatarThemeBindings[t][oldAvatarId]) {
                                                extension_settings.avatarThemeBindings[t][newAvatarId] = extension_settings.avatarThemeBindings[t][oldAvatarId];
                                                delete extension_settings.avatarThemeBindings[t][oldAvatarId];
                                            }
                                        }
                                    }
                                    if (extension_settings.avatarThemeCrops) {
                                        for (const t in extension_settings.avatarThemeCrops) {
                                            if (extension_settings.avatarThemeCrops[t][oldAvatarId]) {
                                                const oldOriginalCropPath = extension_settings.avatarThemeCrops[t][oldAvatarId][oldAvatarId];
                                                if (oldOriginalCropPath) {
                                                    deleteFromBackend(oldOriginalCropPath);
                                                    delete extension_settings.avatarThemeCrops[t][oldAvatarId][oldAvatarId];
                                                }
                                                extension_settings.avatarThemeCrops[t][newAvatarId] = extension_settings.avatarThemeCrops[t][oldAvatarId];
                                                delete extension_settings.avatarThemeCrops[t][oldAvatarId];
                                            }
                                        }
                                    }
                                    saveSettingsDebounced();
                                    refreshAvatarOverrides();
                                }
                                clearInterval(migrateInterval);
                            }
                        }
                        if (checkCount > 20) clearInterval(migrateInterval);
                    }, 500);
                }
            }
        }
    }, true);

    document.addEventListener('error', keepOverriddenAvatarOnError, true);

    // user 头像轮替：按发送的消息计数
    const stContext = getStContext();
    stContext?.eventSource?.on(stContext.eventTypes.MESSAGE_SENT, onMessageSent);

    console.log('[Avatar Gallery & Cropper] Successfully Loaded.');

    const observer = new MutationObserver((mutations) => {
        mutations.forEach((mutation) => {
            // 头像 src 被改（换图、懒加载、角色卡脚本）：重新判断并套用；style 被改：把覆盖抢回来
            if (mutation.type === 'attributes') {
                const target = mutation.target;
                if (target instanceof HTMLImageElement && target.matches(AVATAR_IMG_SELECTOR)) {
                    try {
                        if (mutation.attributeName === 'style') reapplyAfterStyleChange(target);
                        else applyAvatarOverride(target);
                    } catch (e) {
                        console.error('[Avatar Gallery & Cropper] 套用头像覆盖失败', target, e);
                    }
                }
                return;
            }

            mutation.addedNodes.forEach((node) => {
                if (node.nodeType === Node.ELEMENT_NODE) {
                    // 1. 监听放大头像弹窗：先认领身份，再注入控制条
                    const zoomedList = node.classList.contains('zoomed_avatar') ? [node] : node.querySelectorAll('.zoomed_avatar');
                    zoomedList.forEach((zoomed) => {
                        adoptZoomIdentity(zoomed);
                        injectControlBarButtons(zoomed);
                    });

                    // 2. 监听新的聊天消息并注入图库管理快捷按钮
                    if (node.classList.contains('mes')) {
                        injectChatButton(node);
                    } else {
                        const messages = node.querySelectorAll('.mes');
                        messages.forEach(injectChatButton);
                    }

                    // 3. 新出现的头像套用替换
                    applyAvatarOverridesIn(node);
                }
            });
        });
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'style'] });
});
