// サーバー設定に合わせてデータファイルのパスを変更
const DATA_FILE = '/data/map_data.json';

// 水害データ（昨年の先輩が作成したデータを活用）
const FLOODING_FILES = [
    '/data/honnatugieki.geojson',
    '/data/jikkenn.geojson',
];

// 液状化データ
const LIQUEFACTION_FILES = [
    '/data/ekijouka.geojson'
];

// 土砂災害データ
const LANDSLIDE_FILES = [
    '/data/dosekiryuu.geojson',
    '/data/kyuukeisha.geojson'
];

// 地震（建物倒壊等）データ
const COLLAPSE_FILES = [
    '/data/earthquake.geojson'
];

// 初期固定の現在地の設定（本厚木駅北口広場）
const FIXED_CURRENT_LOCATION = {
    lat: 35.44004536203736,
    lng: 139.3644045490304,
    title: "本厚木駅北口広場"
};

// 高速当たり判定用の空間グリッドサイズ（約200m四方）
const SPATIAL_GRID_SIZE = 0.002;

// 迂回を絶対に諦めないための上限（通常ルートより安全なら、この範囲内で必ず迂回＋赤点線を表示）
const MAX_HARD_DETOUR_RATIO = 3.5;
const MAX_HARD_DETOUR_EXTRA_METERS = 2500;

// 同じ安全度とみなす通過距離の刻み幅（目的地付近のかすり差だけで大回りしないため）
const HAZARD_BUCKET_METERS = 15;

// 往復（ヒゲ状の寄り道）判定の設定
const SPUR_MAX_LOOP_METERS = 380;
const SPUR_MAX_GAP_METERS = 12;
const SPUR_MIN_REQUERY_METERS = 8;

let map;
let infoWindow;
let nearestShelter = null;
let directionsService;
let elevationService = null;       // 坂道・高低差計算用（Elevation API）
let elevationApiDisabled = false;  // API未有効時に毎回の不要通信を防ぐフラグ
let recommendedRoutePolyline = null; // 推奨ルート（青実線：白丸ドット・重複ピンを出さず直接描画）
let normalRoutePolyline = null;      // 迂回発生時に「通常の最短ルート」を赤点線で比較表示
let fallbackRoutePolyline = null;    // API一時障害時のフォールバック経路ライン
let geocoder;
let currentLocationMarker = null;
let currentLocation = FIXED_CURRENT_LOCATION;

// キャッシュ・状態管理変数
let cachedShelters = null;
let shelterMarkers = [];
let lastGeocodedAddress = null;
let preloadPromise = null;
let hasSearchedRoute = false;
let activeRouteRequestId = 0; // ボタン連打時の上書き防止用ID

// 複数選択対応（Setで管理：単体〜全4種類同時まで対応）
const selectedDisasters = new Set();

// 各ハザードレイヤーと表示フラグ
let floodLayer = null;
let liquefactionLayer = null;
let landslideLayer = null;
let collapseLayer = null;

let isFloodVisible = false;
let isLiquefactionVisible = false;
let isLandslideVisible = false;
let isCollapseVisible = false;

// 高速当たり判定用の空間グリッド格納庫（マス目ごとに該当ポリゴンだけを保持）
const hazardSpatialGrid = {
    flood: new Map(),
    landslide: new Map(),
    collapse: new Map(),
    liquefaction: new Map()
};

const DISASTER_LABELS = {
    flood: '水害',
    landslide: '土砂災害',
    collapse: '地震（建物倒壊等）',
    liquefaction: '地震（液状化）'
};

/**
 * Google Maps APIのロード完了後に呼び出される初期化関数
 */
async function initMap() {
    const { Map } = await google.maps.importLibrary("maps");

    map = new Map(document.getElementById("map"), {
        zoom: 14,
        center: currentLocation,
        mapId: "DEMO_MAP_ID"
    });

    infoWindow = new google.maps.InfoWindow();
    directionsService = new google.maps.DirectionsService();
    geocoder = new google.maps.Geocoder();

    // 標高・勾配取得サービスを初期化（未有効環境でもエラーで止めない）
    try {
        elevationService = new google.maps.ElevationService();
    } catch (e) {
        elevationService = null;
        console.warn('ElevationServiceの初期化をスキップしました:', e);
    }

    // 裏側で全データを事前読み込み
    preloadPromise = preloadAllData();

    console.log("地図の初期化が完了しました。");
}

/**
 * 裏側で避難所データとハザードデータを事前に読み込み、高速判定用グリッドも構築する
 */
async function preloadAllData() {
    const shelterPromise = loadShelterData();

    floodLayer = new google.maps.Data({ map: map });
    floodLayer.setStyle(styleFloodFeature);

    liquefactionLayer = new google.maps.Data({ map: map });
    liquefactionLayer.setStyle(styleLiquefactionFeature);

    landslideLayer = new google.maps.Data({ map: map });
    landslideLayer.setStyle(styleLandslideFeature);

    collapseLayer = new google.maps.Data({ map: map });
    collapseLayer.setStyle(styleCollapseFeature);

    const loadGeoJsonToLayer = async (files, layer, disasterKey, label) => {
        hazardSpatialGrid[disasterKey].clear();
        let polyCount = 0;

        const promises = files.map(filePath =>
            fetch(filePath)
                .then(res => {
                    if (!res.ok) throw new Error(`読み込み失敗: ${filePath}`);
                    return res.json();
                })
                .catch(err => {
                    console.warn(err.message);
                    return null;
                })
        );
        const geojsons = await Promise.all(promises);
        let count = 0;
        geojsons.forEach(geojson => {
            if (geojson && geojson.type) {
                layer.addGeoJson(geojson);
                polyCount += registerPolygonsToSpatialGrid(geojson, disasterKey);
                count++;
            }
        });
        console.log(`${label}データ読み込み完了 (${count}/${files.length}ファイル / グリッド登録数: ${polyCount})`);
    };

    await Promise.all([
        shelterPromise,
        loadGeoJsonToLayer(FLOODING_FILES, floodLayer, 'flood', '水害'),
        loadGeoJsonToLayer(LIQUEFACTION_FILES, liquefactionLayer, 'liquefaction', '液状化'),
        loadGeoJsonToLayer(LANDSLIDE_FILES, landslideLayer, 'landslide', '土砂災害'),
        loadGeoJsonToLayer(COLLAPSE_FILES, collapseLayer, 'collapse', '地震')
    ]);

    // 全避難所の災害エリア判定を最初に1回だけ事前計算
    precomputeAllShelterHazards();
    applySelectedHazardLayers();
}

/**
 * ルート判定用にポリゴン頂点数を上限80点に間引いて高速化する（地図の見た目には影響なし）
 */
function simplifyRingForRouting(coords, maxPoints = 80) {
    if (coords.length <= maxPoints) return coords;
    const simplified = [];
    const step = coords.length / maxPoints;
    for (let i = 0; i < maxPoints; i++) {
        simplified.push(coords[Math.floor(i * step)]);
    }
    return simplified;
}

/**
 * GeoJSONからポリゴンを抽出し、約200m四方の空間グリッドに登録する
 */
function registerPolygonsToSpatialGrid(geojson, disasterKey) {
    if (!geojson || !Array.isArray(geojson.features)) return 0;

    const gridMap = hazardSpatialGrid[disasterKey];
    let registeredCount = 0;

    geojson.features.forEach(feature => {
        const geom = feature.geometry;
        if (!geom || !geom.coordinates) return;

        const props = feature.properties || {};
        const weight = getFeatureHazardWeight(disasterKey, props);
        const severe = isSevereHazard(disasterKey, weight);

        const addRing = (ring) => {
            if (!Array.isArray(ring) || ring.length < 3) return;
            let minLat = Infinity, maxLat = -Infinity;
            let minLng = Infinity, maxLng = -Infinity;
            const rawCoords = [];

            for (let i = 0; i < ring.length; i++) {
                const lng = Number(ring[i][0]);
                const lat = Number(ring[i][1]);
                if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
                if (lat < minLat) minLat = lat;
                if (lat > maxLat) maxLat = lat;
                if (lng < minLng) minLng = lng;
                if (lng > maxLng) maxLng = lng;
                rawCoords.push({ lat, lng });
            }

            if (rawCoords.length < 3) return;

            const polyObj = {
                disasterKey,
                weight,
                isSevere: severe,
                bbox: { minLat, maxLat, minLng, maxLng },
                coords: simplifyRingForRouting(rawCoords, 80)
            };

            const minRow = Math.floor(minLat / SPATIAL_GRID_SIZE);
            const maxRow = Math.floor(maxLat / SPATIAL_GRID_SIZE);
            const minCol = Math.floor(minLng / SPATIAL_GRID_SIZE);
            const maxCol = Math.floor(maxLng / SPATIAL_GRID_SIZE);

            for (let r = minRow; r <= maxRow; r++) {
                for (let c = minCol; c <= maxCol; c++) {
                    const cellKey = `${r}_${c}`;
                    let bucket = gridMap.get(cellKey);
                    if (!bucket) {
                        bucket = [];
                        gridMap.set(cellKey, bucket);
                    }
                    bucket.push(polyObj);
                }
            }
            registeredCount++;
        };

        if (geom.type === 'Polygon') {
            addRing(geom.coordinates[0]);
        } else if (geom.type === 'MultiPolygon') {
            geom.coordinates.forEach(polygon => {
                if (Array.isArray(polygon) && polygon[0]) {
                    addRing(polygon[0]);
                }
            });
        }
    });

    return registeredCount;
}

/**
 * 全避難所について4種類の災害危険度を事前に1回だけ計算しておく
 */
function precomputeAllShelterHazards() {
    if (!cachedShelters) return;
    const allKeys = ['flood', 'landslide', 'collapse', 'liquefaction'];

    cachedShelters.forEach(shelter => {
        shelter.hazardByType = {};
        allKeys.forEach(key => {
            const res = evaluatePointHazard(shelter.lat, shelter.lng, [key]);
            shelter.hazardByType[key] = res.weight;
        });
        shelter._hazardsPrecomputed = true;
    });
}

/**
 * 各災害の色（危険度ランク）に応じた危険度重みを算出する
 */
function getFeatureHazardWeight(disasterKey, props) {
    // 1. 土砂災害（赤・ピンク）：最優先回避対象
    if (disasterKey === 'landslide') {
        const raw = props['警戒区域区分'] ?? props['区域区分'] ?? props['区域の区分'] ?? props['A33_002'] ?? props['現象区分'] ?? props.rank ?? '';
        const val = String(raw);
        if (val.includes('特別') || val === '2' || val === '4') return 220;
        return 160;
    }

    // 2. 水害（水色）
    if (disasterKey === 'flood') {
        const val = String(props.rank ?? props.RANK ?? props['浸水深'] ?? '2');
        if (val === '4' || val.includes('5.0')) return 120;
        if (val === '3' || val.includes('3.0')) return 95;
        if (val === '2' || val.includes('0.5') || val.includes('1.0')) return 75;
        return 55;
    }

    // 3. 液状化（茶色）
    if (disasterKey === 'liquefaction') {
        const raw = props['液状化危険度'] ?? props['危険度'] ?? props['液状化_12'] ?? props.rank ?? props.GRIDCODE ?? '';
        const val = String(raw);
        if ((val.includes('高い') && !val.includes('やや')) || val === '4') return 110;
        if (val.includes('やや高い') || val === '3') return 80;
        if ((val.includes('低い') && !val.includes('極めて')) || val === '2') return 45;
        return 30;
    }

    // 4. 地震・建物倒壊等（黄〜オレンジ〜赤）
    if (disasterKey === 'collapse') {
        const raw = props['震度分_1'] ?? props['震度'] ?? props.rank ?? props.RANK ?? '';
        const val = String(raw);
        if (val.includes('7') || val.includes('6強')) return 120;
        if (val.includes('6弱') || val === '4') return 85;
        if (val.includes('5強') || val === '3') return 45;
        return 10;
    }

    return 50;
}

/**
 * 重大災害エリア（土砂災害・深い浸水・震度6弱以上・高液状化）か判定する
 */
function isSevereHazard(disasterKey, weight) {
    if (disasterKey === 'landslide') return true;
    if (disasterKey === 'flood') return weight >= 95;
    if (disasterKey === 'collapse') return weight >= 85;
    if (disasterKey === 'liquefaction') return weight >= 110;
    return false;
}

/**
 * 空間グリッドを使って指定座標(lat, lng)の災害接触を瞬時に判定する
 */
function evaluatePointHazard(lat, lng, activeDisasterKeys) {
    let totalWeight = 0;
    let hasSevere = false;
    const hitDisasters = new Set();
    const hitPolygons = [];

    const row = Math.floor(lat / SPATIAL_GRID_SIZE);
    const col = Math.floor(lng / SPATIAL_GRID_SIZE);
    const cellKey = `${row}_${col}`;

    for (const key of activeDisasterKeys) {
        const gridMap = hazardSpatialGrid[key];
        if (!gridMap) continue;
        const polyList = gridMap.get(cellKey);
        if (!polyList || polyList.length === 0) continue;

        let maxWeightForThisDisaster = 0;

        for (let i = 0; i < polyList.length; i++) {
            const poly = polyList[i];
            const b = poly.bbox;
            if (lat < b.minLat || lat > b.maxLat || lng < b.minLng || lng > b.maxLng) {
                continue;
            }
            if (isPointInPolygon(lat, lng, poly.coords)) {
                if (poly.weight > maxWeightForThisDisaster) {
                    maxWeightForThisDisaster = poly.weight;
                }
                if (poly.isSevere) {
                    hasSevere = true;
                }
                hitDisasters.add(key);
                hitPolygons.push(poly);
            }
        }

        totalWeight += maxWeightForThisDisaster;
    }

    return {
        weight: totalWeight,
        hasSevere,
        hitDisasters: Array.from(hitDisasters),
        hitPolygons
    };
}

/**
 * 避難所オブジェクトの危険度を事前計算キャッシュから瞬時に取得する
 */
function getShelterHazardSummary(shelter, activeKeys) {
    if (activeKeys.length === 0) {
        return { weight: 0, hitDisasters: [] };
    }
    if (shelter._hazardsPrecomputed && shelter.hazardByType) {
        let weight = 0;
        const hitDisasters = [];
        for (const key of activeKeys) {
            const w = shelter.hazardByType[key] || 0;
            if (w > 0) {
                weight += w;
                hitDisasters.push(key);
            }
        }
        return { weight, hitDisasters };
    }
    return evaluatePointHazard(shelter.lat, shelter.lng, activeKeys);
}

/**
 * Ray-Casting法による高速なポリゴン内外判定
 */
function isPointInPolygon(lat, lng, coords) {
    let inside = false;
    for (let i = 0, j = coords.length - 1; i < coords.length; j = i++) {
        const yi = coords[i].lat, xi = coords[i].lng;
        const yj = coords[j].lat, xj = coords[j].lng;

        const intersect = ((yi > lat) !== (yj > lat)) &&
            (lng < ((xj - xi) * (lat - yi)) / ((yj - yi) || 1e-12) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

/**
 * 2点間の距離（メートル）を高速計算する（Haversine法）
 */
function calcDistanceMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLng = (lng2 - lng1) * toRad;
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) *
        Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function toLatLngLiteral(p) {
    return {
        lat: typeof p.lat === 'function' ? p.lat() : Number(p.lat),
        lng: typeof p.lng === 'function' ? p.lng() : Number(p.lng)
    };
}

function calcPathTotalDistanceMeters(path) {
    if (!path || path.length < 2) return 0;
    let total = 0;
    for (let i = 1; i < path.length; i++) {
        const a = toLatLngLiteral(path[i - 1]);
        const b = toLatLngLiteral(path[i]);
        total += calcDistanceMeters(a.lat, a.lng, b.lat, b.lng);
    }
    return total;
}

// =====================================================================
// ▼ GPS取得・緯度経度解析・逆ジオコーディング関数群
// =====================================================================

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function parseLatLngFromText(inputText) {
    const normalized = inputText
        .trim()
        .replace(/，/g, ',')
        .replace(/\u3000/g, ' ')
        .replace(/[−ー]/g, '-');

    const match = normalized.match(/^(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)$/);
    if (!match) return null;

    const lat = parseFloat(match[1]);
    const lng = parseFloat(match[2]);

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return null;
    }

    return { lat, lng };
}

async function reverseGeocodeLocation(lat, lng) {
    if (!geocoder) {
        geocoder = new google.maps.Geocoder();
    }

    return new Promise((resolve) => {
        geocoder.geocode({ location: { lat, lng } }, (results, status) => {
            if (status === 'OK' && results && results[0]) {
                const formatted = results[0].formatted_address.replace(/^日本、\s*/, '');
                resolve(formatted);
            } else {
                console.warn('逆ジオコーディングに失敗しました:', status);
                resolve(null);
            }
        });
    });
}

function getCurrentLocationFromGPS() {
    return new Promise((resolve, reject) => {
        if (!navigator.geolocation) {
            reject(new Error('お使いのブラウザはGPS（位置情報取得）に対応していません。'));
            return;
        }

        const options = {
            enableHighAccuracy: true,
            timeout: 10000,
            maximumAge: 0
        };

        navigator.geolocation.getCurrentPosition(
            (position) => {
                resolve({
                    lat: position.coords.latitude,
                    lng: position.coords.longitude,
                    accuracy: position.coords.accuracy
                });
            },
            (error) => {
                let message = '現在地の取得に失敗しました。';
                switch (error.code) {
                    case error.PERMISSION_DENIED:
                        message = '位置情報の利用が許可されていません。ブラウザの設定を確認してください。';
                        break;
                    case error.POSITION_UNAVAILABLE:
                        message = 'GPS信号などから現在地を特定できませんでした。';
                        break;
                    case error.TIMEOUT:
                        message = '現在地の取得がタイムアウトしました。再度お試しください。';
                        break;
                }
                reject(new Error(message));
            },
            options
        );
    });
}

async function handleGpsClick(autoSearch = true) {
    const routeDetailsElement = document.getElementById('route-details');
    if (routeDetailsElement) {
        routeDetailsElement.innerHTML = `<span style="color: #555;">GPSから現在地を取得中...</span>`;
    }

    try {
        const gpsCoords = await getCurrentLocationFromGPS();
        const addressName = await reverseGeocodeLocation(gpsCoords.lat, gpsCoords.lng);
        const title = addressName || '現在地（GPS取得）';

        const newPos = {
            lat: gpsCoords.lat,
            lng: gpsCoords.lng,
            title: title,
            accuracy: gpsCoords.accuracy,
            source: 'gps'
        };
        currentLocation = newPos;

        const startInput = document.getElementById('start');
        const inputText = addressName || `${gpsCoords.lat.toFixed(6)}, ${gpsCoords.lng.toFixed(6)}`;
        if (startInput) {
            startInput.value = inputText;
        }
        lastGeocodedAddress = inputText;

        if (map) {
            map.setCenter(newPos);
            drawFixedCurrentLocationMarker(newPos);
        }

        if (autoSearch) {
            if (routeDetailsElement) {
                routeDetailsElement.innerHTML = `<span style="color: #555;">安全で短い迂回ルートを計算中...</span>`;
            }
            if (preloadPromise) {
                await preloadPromise;
            }
            hasSearchedRoute = true;
            await executeHazardAwareEvacuation();
        } else if (routeDetailsElement) {
            routeDetailsElement.innerHTML = `<span style="color: #2E7D32;">GPSで現在地を取得しました。「ルート」ボタンで検索できます。</span>`;
        }
    } catch (error) {
        console.error('GPS取得プロセス中にエラーが発生しました:', error);
        if (routeDetailsElement) {
            routeDetailsElement.innerHTML = `<span style="color: red;">${escapeHtml(error.message || 'GPSから現在地を取得できませんでした。')}</span>`;
        }
    }
}

// =====================================================================
// ▲ GPS取得・緯度経度解析ここまで
// =====================================================================

async function updateCurrentLocationFromInput() {
    const startInput = document.getElementById('start');
    const inputValue = startInput ? startInput.value.trim() : '';

    if (!inputValue) {
        alert('現在地（住所・施設名 または 緯度, 経度）を入力するか、GPS取得ボタンを押してください。');
        throw new Error('現在地が未入力です');
    }

    if (inputValue === lastGeocodedAddress && currentLocation) {
        if (map) {
            map.setCenter(currentLocation);
            drawFixedCurrentLocationMarker(currentLocation);
        }
        return currentLocation;
    }

    const parsedCoords = parseLatLngFromText(inputValue);
    if (parsedCoords) {
        const addressName = await reverseGeocodeLocation(parsedCoords.lat, parsedCoords.lng);
        const newPos = {
            lat: parsedCoords.lat,
            lng: parsedCoords.lng,
            title: addressName || `指定座標 (${parsedCoords.lat.toFixed(6)}, ${parsedCoords.lng.toFixed(6)})`,
            source: 'coords'
        };
        currentLocation = newPos;
        lastGeocodedAddress = inputValue;

        if (map) {
            map.setCenter(newPos);
            drawFixedCurrentLocationMarker(newPos);
        }
        return newPos;
    }

    if (!geocoder) {
        geocoder = new google.maps.Geocoder();
    }

    return new Promise((resolve, reject) => {
        geocoder.geocode({ address: inputValue }, (results, status) => {
            if (status === 'OK' && results && results[0]) {
                const newPos = {
                    lat: results[0].geometry.location.lat(),
                    lng: results[0].geometry.location.lng(),
                    title: inputValue,
                    source: 'address'
                };
                currentLocation = newPos;
                lastGeocodedAddress = inputValue;

                if (map) {
                    map.setCenter(newPos);
                    drawFixedCurrentLocationMarker(newPos);
                }
                resolve(newPos);
            } else {
                alert('場所が見つかりませんでした: ' + status);
                reject(status);
            }
        });
    });
}

async function handleSearchClick() {
    const routeDetailsElement = document.getElementById('route-details');
    if (routeDetailsElement) {
        routeDetailsElement.innerHTML = `<span style="color: #555;">安全で短い迂回ルートを計算中...</span>`;
    }

    try {
        if (preloadPromise) {
            await preloadPromise;
        }

        await updateCurrentLocationFromInput();
        hasSearchedRoute = true;
        await executeHazardAwareEvacuation();
    } catch (error) {
        console.error("検索プロセス中にエラーが発生しました:", error);
        if (routeDetailsElement) {
            routeDetailsElement.innerHTML = `<span style="color: red;">現在地の取得またはルート計算に失敗しました。住所または緯度・経度を確認してください。</span>`;
        }
    }
}

async function executeHazardAwareEvacuation() {
    applySelectedHazardLayers();

    const locations = await loadShelterData();
    if (!locations) return;

    const shelterSelection = findBestSafeShelter(locations);
    nearestShelter = shelterSelection.selected;

    if (!nearestShelter) {
        document.getElementById('nearest-shelter-name').textContent = "最近傍避難所が見つかりません。";
        return;
    }

    drawShelterMarkers(locations, nearestShelter);
    updateNearestShelterUI(nearestShelter, shelterSelection);
    await showRouteToNearest();
}

function applySelectedHazardLayers() {
    isFloodVisible = selectedDisasters.has('flood');
    isLiquefactionVisible = selectedDisasters.has('liquefaction');
    isLandslideVisible = selectedDisasters.has('landslide');
    isCollapseVisible = selectedDisasters.has('collapse');

    if (floodLayer) floodLayer.setStyle(styleFloodFeature);
    if (liquefactionLayer) liquefactionLayer.setStyle(styleLiquefactionFeature);
    if (landslideLayer) landslideLayer.setStyle(styleLandslideFeature);
    if (collapseLayer) collapseLayer.setStyle(styleCollapseFeature);
}

async function toggleDisaster(disasterType) {
    if (selectedDisasters.has(disasterType)) {
        selectedDisasters.delete(disasterType);
    } else {
        selectedDisasters.add(disasterType);
    }

    const buttons = document.querySelectorAll('.disaster-btn');
    buttons.forEach(btn => {
        if (selectedDisasters.has(btn.dataset.disaster)) {
            btn.classList.add('active');
        } else {
            btn.classList.remove('active');
        }
    });

    const statusLabel = document.getElementById('selected-disaster-status');
    if (statusLabel) {
        if (selectedDisasters.size === 0) {
            statusLabel.textContent = '選択中: なし';
        } else {
            const names = Array.from(selectedDisasters).map(type => DISASTER_LABELS[type] || type);
            statusLabel.textContent = `選択中: ${names.join(' ＋ ')}`;
        }
    }

    applySelectedHazardLayers();

    if (hasSearchedRoute) {
        const routeDetailsElement = document.getElementById('route-details');
        if (routeDetailsElement) {
            routeDetailsElement.innerHTML = `<span style="color: #1976D2;">選択災害に合わせてルートを計算中...</span>`;
        }
        if (preloadPromise) {
            await preloadPromise;
        }
        await executeHazardAwareEvacuation();
    }
}

function drawFixedCurrentLocationMarker(pos) {
    if (currentLocationMarker) {
        currentLocationMarker.map = null;
    }

    const pinContent = new google.maps.marker.PinElement({
        background: '#4CAF50',
        borderColor: '#2E7D32',
        glyphColor: '#fff',
        scale: 1.2
    }).element;

    const titleText = pos.title || '現在地';

    currentLocationMarker = new google.maps.marker.AdvancedMarkerElement({
        map: map,
        position: pos,
        title: titleText,
        content: pinContent,
    });

    currentLocationMarker.addListener('click', () => {
        const sourceLabel =
            pos.source === 'gps' ? '現在地 / GPS取得'
            : pos.source === 'coords' ? '現在地 / 座標指定'
            : '現在地';

        const accuracyHtml =
            (pos.source === 'gps' && Number.isFinite(pos.accuracy))
                ? `<p style="margin: 4px 0 0; font-size: 0.85em; color: #555;">誤差目安: 約 ${Math.round(pos.accuracy)} m</p>`
                : '';

        infoWindow.setContent(`
            <div style="padding: 10px;">
                <h3>${escapeHtml(titleText)} (${sourceLabel})</h3>
                <p style="margin: 4px 0 0;">緯度: ${pos.lat.toFixed(6)}, 経度: ${pos.lng.toFixed(6)}</p>
                ${accuracyHtml}
            </div>
        `);
        infoWindow.open(map, currentLocationMarker);
    });
}

async function loadShelterData() {
    if (cachedShelters) {
        return cachedShelters;
    }

    try {
        const response = await fetch(DATA_FILE);
        if (!response.ok) {
            throw new Error(`ファイルの読み込みに失敗しました: ${response.status}`);
        }
        const locations = await response.json();

        if (locations.length === 0) {
            console.warn("描画する避難所データがJSONファイルに含まれていません。");
            return null;
        }

        cachedShelters = locations;
        return locations;

    } catch (error) {
        console.error("避難所データの読み込み中にエラーが発生しました:", error);
        document.getElementById('nearest-shelter-name').textContent = `データ読み込みエラー`;
        return null;
    }
}

function styleFloodFeature(feature) {
    const rank = String(feature.getProperty('rank') || '1');
    let color = '#4FC3F7';

    switch (rank) {
        case '1': color = '#81D4FA'; break;
        case '2': color = '#29B6F6'; break;
        case '3': color = '#0288D1'; break;
        case '4': color = '#01579B'; break;
    }

    return {
        visible: isFloodVisible,
        fillColor: color,
        fillOpacity: 0.55,
        strokeWeight: 0,
        clickable: false,
        zIndex: 1
    };
}

function styleLiquefactionFeature(feature) {
    const rawLevel =
        feature.getProperty('液状化危険度') ??
        feature.getProperty('危険度') ??
        feature.getProperty('rank') ??
        feature.getProperty('RANK') ??
        feature.getProperty('GRIDCODE');

    let color = '#9E7B66';

    if (rawLevel !== undefined && rawLevel !== null) {
        const val = String(rawLevel);
        if (val.includes('極めて低い') || val === '1') {
            color = '#C8B2A2';
        } else if (val.includes('低い') || val === '2') {
            color = '#B0907B';
        } else if (val.includes('やや高い') || val === '3') {
            color = '#9E7B66';
        } else if (val.includes('高い') || val === '4') {
            color = '#7D5A44';
        }
    }

    return {
        visible: isLiquefactionVisible,
        fillColor: color,
        fillOpacity: 0.65,
        strokeColor: '#8A6854',
        strokeWeight: 0.5,
        clickable: false,
        zIndex: 2
    };
}

function styleCollapseFeature(feature) {
    const rawLevel =
        feature.getProperty('震度分_1') ??
        feature.getProperty('震度') ??
        feature.getProperty('rank') ??
        feature.getProperty('RANK');

    let color = '#FF9800';
    const val = rawLevel !== undefined && rawLevel !== null ? String(rawLevel) : '';

    if (val.includes('7') || val.includes('6強')) {
        color = '#B71C1C';
    } else if (val.includes('6弱') || val === '4') {
        color = '#E65100';
    } else if (val.includes('5強') || val === '3') {
        color = '#FB8C00';
    } else if (val.includes('5弱') || val === '2') {
        color = '#FDD835';
    } else if (val.includes('4') || val === '1') {
        color = '#FFF59D';
    }

    return {
        visible: isCollapseVisible,
        fillColor: color,
        fillOpacity: 0.6,
        strokeColor: '#E65100',
        strokeWeight: 0.4,
        clickable: false,
        zIndex: 4
    };
}

function styleLandslideFeature(feature) {
    const rawLevel =
        feature.getProperty('警戒区域区分') ??
        feature.getProperty('区域区分') ??
        feature.getProperty('区域の区分') ??
        feature.getProperty('A33_002') ??
        feature.getProperty('現象区分') ??
        feature.getProperty('危険度') ??
        feature.getProperty('rank') ??
        feature.getProperty('RANK');

    let color = '#F44336';
    const val = rawLevel !== undefined && rawLevel !== null ? String(rawLevel) : '';

    if (val.includes('特別') || val === '2' || val === '4') {
        color = '#F44336';
    } else if (val.includes('警戒') || val === '1' || val === '3') {
        color = '#F06292';
    }

    return {
        visible: isLandslideVisible,
        fillColor: color,
        fillOpacity: 0.65,
        strokeColor: '#C62828',
        strokeWeight: 0.6,
        clickable: false,
        zIndex: 3
    };
}

function drawShelterMarkers(locations, nearestShelter) {
    shelterMarkers.forEach(m => {
        m.map = null;
    });
    shelterMarkers = [];

    const activeKeys = Array.from(selectedDisasters);

    locations.forEach(point => {
        const isTargetShelter = nearestShelter && point.title === nearestShelter.title;
        const hazardCheck = getShelterHazardSummary(point, activeKeys);
        const isUnsafe = hazardCheck.weight >= 75;

        let background;
        let borderColor;

        if (isTargetShelter) {
            background = '#F44336';
            borderColor = '#B71C1C';
        } else if (isUnsafe) {
            background = '#9E9E9E';
            borderColor = '#616161';
        } else if (point.level === 2) {
            background = '#FF9800';
            borderColor = '#EF6C00';
        } else if (point.level === 1) {
            background = '#4CAF50';
            borderColor = '#2E7D32';
        } else {
            background = '#2196F3';
            borderColor = '#1976D2';
        }

        const pinElement = new google.maps.marker.PinElement({
            background: background,
            borderColor: borderColor,
            glyphColor: '#fff',
            scale: isTargetShelter ? 1.25 : (isUnsafe ? 0.85 : 1.0)
        });

        const marker = new google.maps.marker.AdvancedMarkerElement({
            map: map,
            position: { lat: point.lat, lng: point.lng },
            title: point.title,
            content: pinElement.element
        });

        marker.addListener('click', () => {
            const safetyText = isUnsafe
                ? `<p style="color:#D32F2F; font-weight:bold;">⚠️ 選択中の災害エリア内のため避難対象外</p>`
                : `<p style="color:#2E7D32; font-weight:bold;">✅ 現在の災害条件で避難可能</p>`;

            infoWindow.setContent(`
                <div style="padding: 10px; min-width: 250px;">
                    <h3>${isTargetShelter ? '推奨避難所: ' : '避難所: '}${escapeHtml(point.title)}</h3>
                    ${safetyText}
                    <p style="margin: 5px 0;"><strong>災害区分:</strong> ${escapeHtml(point.category || '不明')}</p>
                    <hr style="border-top: 1px solid #eee; margin: 10px 0;">
                    <p><strong>住所:</strong> ${escapeHtml(point.api_address || point.original_address || '')}</p>
                </div>
            `);
            infoWindow.open(map, marker);
        });

        shelterMarkers.push(marker);
    });
}

function updateNearestShelterUI(nearestShelter, shelterSelection) {
    const distanceKm = (nearestShelter.distance / 1000).toFixed(2);
    let extraNote = '';
    if (shelterSelection && shelterSelection.switchedFrom) {
        const avoidedNames = shelterSelection.switchedFrom.hitDisasters.map(k => DISASTER_LABELS[k] || k).join('・');
        extraNote = ` ※最寄りの「${shelterSelection.switchedFrom.title}」は${avoidedNames}エリア内のため変更`;
    }
    document.getElementById('nearest-shelter-name').textContent = `${nearestShelter.title} (直線距離: ${distanceKm} km)${extraNote}`;
    const showRouteBtn = document.getElementById('show-route-button');
    if (showRouteBtn) showRouteBtn.disabled = false;
}

function findBestSafeShelter(shelters) {
    const currentLatLng = new google.maps.LatLng(currentLocation.lat, currentLocation.lng);
    const activeKeys = Array.from(selectedDisasters);

    const level0Shelters = shelters.filter(shelter => shelter.level === 0);
    const candidatePool = level0Shelters.length > 0 ? level0Shelters : shelters;

    const evaluated = candidatePool.map(shelter => {
        const shelterPos = new google.maps.LatLng(shelter.lat, shelter.lng);
        const distanceInMeters = google.maps.geometry.spherical.computeDistanceBetween(currentLatLng, shelterPos);
        const hazard = getShelterHazardSummary(shelter, activeKeys);

        return {
            ...shelter,
            distance: distanceInMeters,
            hazardWeight: hazard.weight,
            hitDisasters: hazard.hitDisasters
        };
    });

    evaluated.sort((a, b) => a.distance - b.distance);

    const closestOverall = evaluated[0] || null;
    if (!closestOverall) {
        return { selected: null, switchedFrom: null };
    }

    const safeShelters = evaluated.filter(s => s.hazardWeight < 75);
    if (safeShelters.length > 0) {
        const bestSafe = safeShelters[0];
        const switchedFrom = (bestSafe.title !== closestOverall.title) ? closestOverall : null;
        return { selected: bestSafe, switchedFrom };
    }

    evaluated.sort((a, b) => (a.hazardWeight - b.hazardWeight) || (a.distance - b.distance));
    return { selected: evaluated[0], switchedFrom: null };
}

async function showRouteToNearest() {
    if (!nearestShelter) {
        document.getElementById('route-details').innerHTML =
            `<span style="color: red;">最も近い避難所が見つかりませんでした。</span>`;
        return;
    }

    const reqId = ++activeRouteRequestId;
    const result = await calculateHazardAvoidingRoute(nearestShelter, reqId);
    if (reqId !== activeRouteRequestId || !result) {
        return; // より新しい検索が始まっているため古い結果を破棄
    }
    displayRouteResult(result, nearestShelter);
}

// =====================================================================
// ▼ 往復・Uターン（ヒゲ状の寄り道）検出＆自動除去モジュール
// =====================================================================

function collectRoutePathPoints(route) {
    const pts = [];
    (route.legs || []).forEach(leg => {
        (leg.steps || []).forEach(step => {
            (step.path || []).forEach(p => {
                pts.push(p);
            });
        });
    });
    if (pts.length >= 2) return pts;
    return route.overview_path || [];
}

function densifyLatLngPathToXY(latLngPath, stepMeters = 4) {
    if (!latLngPath || latLngPath.length === 0) return [];
    const first = toLatLngLiteral(latLngPath[0]);
    const M_PER_LAT = 111320;
    const M_PER_LNG = 111320 * Math.cos((first.lat * Math.PI) / 180);

    let approxTotal = 0;
    for (let i = 1; i < latLngPath.length; i++) {
        const p1 = toLatLngLiteral(latLngPath[i - 1]);
        const p2 = toLatLngLiteral(latLngPath[i]);
        approxTotal += Math.hypot((p2.lng - p1.lng) * M_PER_LNG, (p2.lat - p1.lat) * M_PER_LAT);
    }
    const effectiveStep = Math.max(stepMeters, approxTotal / 1200);

    const xy = [];
    for (let i = 0; i < latLngPath.length; i++) {
        const p = toLatLngLiteral(latLngPath[i]);
        const x = (p.lng - first.lng) * M_PER_LNG;
        const y = (p.lat - first.lat) * M_PER_LAT;

        if (xy.length === 0) {
            xy.push({ x, y, lat: p.lat, lng: p.lng });
            continue;
        }
        const prev = xy[xy.length - 1];
        const segLen = Math.hypot(x - prev.x, y - prev.y);
        if (segLen < 0.5) continue;

        if (segLen > effectiveStep) {
            const pieces = Math.ceil(segLen / effectiveStep);
            for (let k = 1; k <= pieces; k++) {
                const t = k / pieces;
                xy.push({
                    x: prev.x + (x - prev.x) * t,
                    y: prev.y + (y - prev.y) * t,
                    lat: prev.lat + (p.lat - prev.lat) * t,
                    lng: prev.lng + (p.lng - prev.lng) * t
                });
            }
        } else {
            xy.push({ x, y, lat: p.lat, lng: p.lng });
        }
    }
    return xy;
}

/**
 * 街区をぐるっと回る通常迂回は残し、同じ細い道・脇道を往復する「ヒゲ状寄り道」だけ判定する
 */
function isNarrowOutAndBackSpur(xy, i, j, k, maxR) {
    const corridorLimit = Math.min(14, Math.max(8, maxR * 0.42));

    const outStep = Math.max(1, Math.floor((k - i) / 12));
    for (let a = i; a <= k; a += outStep) {
        let minD = Infinity;
        for (let b = k; b <= j; b++) {
            const d = Math.hypot(xy[a].x - xy[b].x, xy[a].y - xy[b].y);
            if (d < minD) minD = d;
            if (minD <= corridorLimit) break;
        }
        if (minD > corridorLimit) return false;
    }

    const inStep = Math.max(1, Math.floor((j - k) / 12));
    for (let b = k; b <= j; b += inStep) {
        let minD = Infinity;
        for (let a = i; a <= k; a++) {
            const d = Math.hypot(xy[b].x - xy[a].x, xy[b].y - xy[a].y);
            if (d < minD) minD = d;
            if (minD <= corridorLimit) break;
        }
        if (minD > corridorLimit) return false;
    }

    return true;
}

/**
 * 往復区間を除去した後の不要な一直線上の中間点を間引いて描画を軽くする
 */
function simplifyLatLngPath(pts, toleranceMeters = 0.8) {
    if (!pts || pts.length <= 2) return pts || [];
    const base = pts[0];
    const M_PER_LAT = 111320;
    const M_PER_LNG = 111320 * Math.cos((base.lat * Math.PI) / 180);

    const xy = pts.map(p => ({
        x: (p.lng - base.lng) * M_PER_LNG,
        y: (p.lat - base.lat) * M_PER_LAT,
        lat: p.lat,
        lng: p.lng
    }));

    const simplifiedXY = simplifyPathRDP(xy, toleranceMeters);
    return simplifiedXY.map(p => ({ lat: p.lat, lng: p.lng }));
}

/**
 * 経由地スナップ等で発生した「往復・寄り道（ヒゲ）」を検出して切り落とす
 */
function detectAndRemoveSpurs(route) {
    const rawPath = collectRoutePathPoints(route);
    if (rawPath.length < 2) {
        return {
            cleanPath: [],
            removedSpurs: [],
            totalSpurMeters: 0,
            rawDistanceMeters: 0,
            cleanDistanceMeters: 0,
            uturnCount: 0
        };
    }

    const xy = densifyLatLngPathToXY(rawPath, 4);
    if (xy.length < 3) {
        const simple = rawPath.map(toLatLngLiteral);
        const dist = calcPathTotalDistanceMeters(simple);
        return {
            cleanPath: simple,
            removedSpurs: [],
            totalSpurMeters: 0,
            rawDistanceMeters: Math.round(dist),
            cleanDistanceMeters: Math.round(dist),
            uturnCount: 0
        };
    }

    const n = xy.length;
    const cum = new Float64Array(n);
    for (let i = 1; i < n; i++) {
        cum[i] = cum[i - 1] + Math.hypot(xy[i].x - xy[i - 1].x, xy[i].y - xy[i - 1].y);
    }

    const cleanedXY = [];
    const removedSpurs = [];
    let totalSpurMeters = 0;

    for (let i = 0; i < n; i++) {
        cleanedXY.push(xy[i]);

        let bestJ = -1;
        let bestK = -1;

        for (let j = i + 2; j < n; j++) {
            const loopLen = cum[j] - cum[i];
            if (loopLen > SPUR_MAX_LOOP_METERS) break;
            if (loopLen < 8) continue;

            const gap = Math.hypot(xy[j].x - xy[i].x, xy[j].y - xy[i].y);
            if (gap > Math.min(SPUR_MAX_GAP_METERS, loopLen * 0.28)) continue;

            let maxR = -1;
            let kIdx = -1;
            for (let m = i + 1; m < j; m++) {
                const r = Math.hypot(xy[m].x - xy[i].x, xy[m].y - xy[i].y);
                if (r > maxR) {
                    maxR = r;
                    kIdx = m;
                }
            }

            if (maxR >= 3.5 && kIdx > i && kIdx < j && isNarrowOutAndBackSpur(xy, i, j, kIdx, maxR)) {
                bestJ = j;
                bestK = kIdx;
            }
        }

        if (bestJ !== -1) {
            const baseLoopLen = cum[bestJ] - cum[i];
            let optI = i;
            let optJ = bestJ;
            let optGap = Math.hypot(xy[bestJ].x - xy[i].x, xy[bestJ].y - xy[i].y);

            // 角を斜めに削らないよう、入口・出口の距離が最小になる交差点ペアに微調整する
            const iEnd = Math.min(i + 4, bestK - 2);
            const jStart = Math.max(bestK + 2, bestJ - 4);
            const jEnd = Math.min(n - 1, bestJ + 4);
            for (let i2 = i; i2 <= iEnd; i2++) {
                for (let j2 = jStart; j2 <= jEnd; j2++) {
                    const len2 = cum[j2] - cum[i2];
                    if (len2 < baseLoopLen * 0.6) continue;
                    const g2 = Math.hypot(xy[j2].x - xy[i2].x, xy[j2].y - xy[i2].y);
                    if (g2 < optGap) {
                        optGap = g2;
                        optI = i2;
                        optJ = j2;
                    }
                }
            }

            for (let m = i + 1; m <= optI; m++) {
                cleanedXY.push(xy[m]);
            }

            const spurLen = cum[optJ] - cum[optI];
            totalSpurMeters += spurLen;
            removedSpurs.push({
                entryPoint: { lat: xy[optI].lat, lng: xy[optI].lng },
                tipPoint: { lat: xy[bestK].lat, lng: xy[bestK].lng },
                lengthMeters: Math.round(spurLen)
            });

            i = optJ - 1;
        }
    }

    const cleanPath = simplifyLatLngPath(
        cleanedXY.map(p => ({ lat: p.lat, lng: p.lng })),
        0.8
    );

    const rawDistanceMeters = Math.round(cum[n - 1]);
    const cleanDistanceMeters = Math.round(calcPathTotalDistanceMeters(cleanPath));

    // GoogleがUターン指示を返している数＋除去できた往復箇所数を記録
    let uturnCount = removedSpurs.length;
    (route.legs || []).forEach(leg => {
        (leg.steps || []).forEach(step => {
            if (String(step.maneuver || '').includes('uturn')) {
                uturnCount++;
            }
        });
    });

    return {
        cleanPath,
        removedSpurs,
        totalSpurMeters: Math.round(totalSpurMeters),
        rawDistanceMeters,
        cleanDistanceMeters,
        uturnCount
    };
}

/**
 * 往復（ヒゲ）が検出されたとき、該当する経由地を本道側の交差点(entryPoint)へ差し替える候補を作る
 */
function generateSpurFixWaypointSets(usedWaypoints, removedSpurs, activeKeys) {
    if (!usedWaypoints || usedWaypoints.length === 0 || !removedSpurs || removedSpurs.length === 0) {
        return [];
    }

    const candidates = [];
    const replaced = usedWaypoints.map(wp => ({ ...wp }));
    let changed = false;

    removedSpurs.forEach(spur => {
        if (spur.lengthMeters < SPUR_MIN_REQUERY_METERS) return;
        let closestIdx = -1;
        let minDist = Infinity;

        replaced.forEach((wp, idx) => {
            const d = calcDistanceMeters(wp.lat, wp.lng, spur.tipPoint.lat, spur.tipPoint.lng);
            if (d < minDist) {
                minDist = d;
                closestIdx = idx;
            }
        });

        if (closestIdx !== -1 && minDist <= 85) {
            if (evaluatePointHazard(spur.entryPoint.lat, spur.entryPoint.lng, activeKeys).weight === 0) {
                replaced[closestIdx] = { ...spur.entryPoint };
                changed = true;
            }
        }
    });

    if (changed && !isSameWaypointSet(replaced, usedWaypoints, 5)) {
        candidates.push(replaced);
    }

    // 往復を引き起こした経由地そのものを抜いた版も念のため試す
    if (usedWaypoints.length >= 2) {
        removedSpurs.forEach(spur => {
            if (spur.lengthMeters < SPUR_MIN_REQUERY_METERS) return;
            let closestIdx = -1;
            let minDist = Infinity;
            usedWaypoints.forEach((wp, idx) => {
                const d = calcDistanceMeters(wp.lat, wp.lng, spur.tipPoint.lat, spur.tipPoint.lng);
                if (d < minDist) {
                    minDist = d;
                    closestIdx = idx;
                }
            });
            if (closestIdx !== -1 && minDist <= 85) {
                candidates.push(usedWaypoints.filter((_, idx) => idx !== closestIdx));
            }
        });
    }

    return candidates.slice(0, 3);
}

// =====================================================================
// ▼ ローカル A* 探索＋タイト迂回候補生成＋短縮（プルーニング）群
// =====================================================================

class MinHeap {
    constructor() {
        this.data = [];
    }
    get size() {
        return this.data.length;
    }
    push(node) {
        const d = this.data;
        d.push(node);
        let i = d.length - 1;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (d[p].f <= d[i].f) break;
            const tmp = d[p];
            d[p] = d[i];
            d[i] = tmp;
            i = p;
        }
    }
    pop() {
        const d = this.data;
        if (d.length === 0) return null;
        const top = d[0];
        const last = d.pop();
        if (d.length > 0) {
            d[0] = last;
            let i = 0;
            const len = d.length;
            while (true) {
                const l = (i << 1) + 1;
                const r = l + 1;
                let smallest = i;
                if (l < len && d[l].f < d[smallest].f) smallest = l;
                if (r < len && d[r].f < d[smallest].f) smallest = r;
                if (smallest === i) break;
                const tmp = d[i];
                d[i] = d[smallest];
                d[smallest] = tmp;
                i = smallest;
            }
        }
        return top;
    }
}

function simplifyPathRDP(pts, epsilon) {
    if (pts.length <= 2) return pts;
    const start = pts[0];
    const end = pts[pts.length - 1];
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const len = Math.hypot(dx, dy);

    let maxDist = -1;
    let index = -1;
    for (let i = 1; i < pts.length - 1; i++) {
        let dist;
        if (len < 1e-6) {
            dist = Math.hypot(pts[i].x - start.x, pts[i].y - start.y);
        } else {
            dist = Math.abs(dy * pts[i].x - dx * pts[i].y + end.x * start.y - end.y * start.x) / len;
        }
        if (dist > maxDist) {
            maxDist = dist;
            index = i;
        }
    }

    if (maxDist > epsilon && index !== -1) {
        const left = simplifyPathRDP(pts.slice(0, index + 1), epsilon);
        const right = simplifyPathRDP(pts.slice(index), epsilon);
        return left.slice(0, -1).concat(right);
    }
    return [start, end];
}

function selectTopCornerWaypoints(corners, originXY, destXY, maxCount = 3) {
    const kept = [...corners];
    while (kept.length > maxCount) {
        let minImpact = Infinity;
        let removeIdx = 0;

        for (let i = 0; i < kept.length; i++) {
            const prev = i === 0 ? originXY : kept[i - 1];
            const next = i === kept.length - 1 ? destXY : kept[i + 1];
            const dx = next.x - prev.x;
            const dy = next.y - prev.y;
            const len = Math.hypot(dx, dy);
            const cur = kept[i];
            const impact = len < 1e-6
                ? Math.hypot(cur.x - prev.x, cur.y - prev.y)
                : Math.abs(dy * cur.x - dx * cur.y + next.x * prev.y - next.y * prev.x) / len;

            if (impact < minImpact) {
                minImpact = impact;
                removeIdx = i;
            }
        }
        kept.splice(removeIdx, 1);
    }
    return kept;
}

/**
 * 空間グリッド上で A* 探索を行い、災害エリア（黄色エリア含む）を厳格に避ける最短経由地を返す
 */
function findAStarDetourWaypoints(originPos, destPos, activeKeys, options = {}) {
    const {
        bufferMeters = 20,
        blockSide = null,
        maxWaypoints = 3
    } = options;

    const midLat = (originPos.lat + destPos.lat) / 2;
    const M_PER_LAT = 111320;
    const M_PER_LNG = 111320 * Math.cos((midLat * Math.PI) / 180);

    const destX = (destPos.lng - originPos.lng) * M_PER_LNG;
    const destY = (destPos.lat - originPos.lat) * M_PER_LAT;
    const directDist = Math.hypot(destX, destY);
    if (directDist < 20) return null;

    const ux = destX / directDist;
    const uy = destY / directDist;
    const nx = -uy;
    const ny = ux;

    const pad = Math.max(400, Math.min(directDist * 0.75, 900));
    const minX = Math.min(0, destX) - pad;
    const maxX = Math.max(0, destX) + pad;
    const minY = Math.min(0, destY) - pad;
    const maxY = Math.max(0, destY) + pad;

    const spanX = maxX - minX;
    const spanY = maxY - minY;
    let cellSize = Math.max(25, Math.ceil(Math.max(spanX, spanY) / 72));
    let cols = Math.ceil(spanX / cellSize) + 1;
    let rows = Math.ceil(spanY / cellSize) + 1;

    while (cols * rows > 8000) {
        cellSize = Math.ceil(cellSize * 1.15);
        cols = Math.ceil(spanX / cellSize) + 1;
        rows = Math.ceil(spanY / cellSize) + 1;
    }

    const total = cols * rows;
    const sCol = Math.max(0, Math.min(cols - 1, Math.round((0 - minX) / cellSize)));
    const sRow = Math.max(0, Math.min(rows - 1, Math.round((0 - minY) / cellSize)));
    const gCol = Math.max(0, Math.min(cols - 1, Math.round((destX - minX) / cellSize)));
    const gRow = Math.max(0, Math.min(rows - 1, Math.round((destY - minY) / cellSize)));

    const startIdx = sRow * cols + sCol;
    const goalIdx = gRow * cols + gCol;
    if (startIdx === goalIdx) return null;

    const toLatLng = (x, y) => ({
        lat: originPos.lat + y / M_PER_LAT,
        lng: originPos.lng + x / M_PER_LNG
    });

    const cellHazardCache = new Float64Array(total);
    cellHazardCache.fill(-1);

    const getCellHazardMult = (idx, cx, cy) => {
        if (idx === startIdx || idx === goalIdx) return 0;
        const cached = cellHazardCache[idx];
        if (cached >= 0) return cached;

        let mult = 0;

        if (blockSide) {
            const t = (cx * ux + cy * uy) / directDist;
            if (t >= 0.04 && t <= 0.96) {
                const perp = cx * nx + cy * ny;
                if ((blockSide === 'left' && perp > 10) || (blockSide === 'right' && perp < -10)) {
                    mult = 500;
                }
            }
        }

        if (mult === 0) {
            const centerLL = toLatLng(cx, cy);
            const res = evaluatePointHazard(centerLL.lat, centerLL.lng, activeKeys);
            if (res.weight > 0) {
                mult = res.hasSevere ? 140 : 60;
            } else if (bufferMeters > 0) {
                const dLat = bufferMeters / M_PER_LAT;
                const dLng = bufferMeters / M_PER_LNG;
                const offsets = [
                    [dLat, 0],
                    [-dLat, 0],
                    [0, dLng],
                    [0, -dLng]
                ];
                let hitBuf = false;
                for (let k = 0; k < offsets.length; k++) {
                    if (evaluatePointHazard(centerLL.lat + offsets[k][0], centerLL.lng + offsets[k][1], activeKeys).weight > 0) {
                        hitBuf = true;
                        break;
                    }
                }
                if (hitBuf) {
                    mult = 20;
                }
            }
        }

        cellHazardCache[idx] = mult;
        return mult;
    };

    const gScore = new Float64Array(total);
    gScore.fill(Infinity);
    const parent = new Int32Array(total);
    parent.fill(-1);
    const closed = new Uint8Array(total);

    const open = new MinHeap();
    gScore[startIdx] = 0;
    const startX = minX + sCol * cellSize;
    const startY = minY + sRow * cellSize;
    open.push({ idx: startIdx, col: sCol, row: sRow, f: Math.hypot(destX - startX, destY - startY) });

    const dirs = [
        [1, 0, cellSize],
        [-1, 0, cellSize],
        [0, 1, cellSize],
        [0, -1, cellSize],
        [1, 1, cellSize * Math.SQRT2],
        [1, -1, cellSize * Math.SQRT2],
        [-1, 1, cellSize * Math.SQRT2],
        [-1, -1, cellSize * Math.SQRT2]
    ];

    let iterations = 0;
    const maxIterations = Math.min(total * 2, 14000);
    let found = false;

    while (open.size > 0 && iterations++ < maxIterations) {
        const cur = open.pop();
        if (closed[cur.idx]) continue;
        closed[cur.idx] = 1;

        if (cur.idx === goalIdx) {
            found = true;
            break;
        }

        const baseG = gScore[cur.idx];
        for (let d = 0; d < dirs.length; d++) {
            const nc = cur.col + dirs[d][0];
            const nr = cur.row + dirs[d][1];
            if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;

            const nIdx = nr * cols + nc;
            if (closed[nIdx]) continue;

            const nxPos = minX + nc * cellSize;
            const nyPos = minY + nr * cellSize;
            const hMult = getCellHazardMult(nIdx, nxPos, nyPos);
            const tentativeG = baseG + dirs[d][2] * (1 + hMult);

            if (tentativeG < gScore[nIdx]) {
                gScore[nIdx] = tentativeG;
                parent[nIdx] = cur.idx;
                const h = Math.hypot(destX - nxPos, destY - nyPos);
                open.push({ idx: nIdx, col: nc, row: nr, f: tentativeG + h });
            }
        }
    }

    if (!found) return null;

    const rawPts = [];
    let cIdx = goalIdx;
    let guard = 0;

    while (cIdx !== -1 && guard++ <= total) {
        const r = Math.floor(cIdx / cols);
        const c = cIdx % cols;
        rawPts.push({ x: minX + c * cellSize, y: minY + r * cellSize });
        if (cIdx === startIdx) break;
        cIdx = parent[cIdx];
    }
    rawPts.reverse();

    if (rawPts.length < 3) return null;

    const epsilon = Math.max(28, cellSize * 1.3);
    const simplified = simplifyPathRDP(rawPts, epsilon);
    let corners = simplified.slice(1, -1);

    corners = corners.filter(pt => {
        const distStart = Math.hypot(pt.x, pt.y);
        const distGoal = Math.hypot(destX - pt.x, destY - pt.y);
        if (distStart < 35 || distGoal < 35) return false;
        const ll = toLatLng(pt.x, pt.y);
        return evaluatePointHazard(ll.lat, ll.lng, activeKeys).weight === 0;
    });

    if (corners.length === 0) return null;

    if (corners.length > maxWaypoints) {
        corners = selectTopCornerWaypoints(corners, { x: 0, y: 0 }, { x: destX, y: destY }, maxWaypoints);
    }

    return corners.map(pt => toLatLng(pt.x, pt.y));
}

/**
 * 赤点線（通常ルート）がぶつかった災害エリアの「すぐ外側（30m・75m）」をかすめる最短迂回候補を生成する
 */
function generateTightEdgeBypassCandidates(normalRisk, activeKeys, originPos, destPos) {
    const hitPolys = (normalRisk.hitPolygons || [])
        .filter(p => (p.bbox.maxLat - p.bbox.minLat) < 0.03 && (p.bbox.maxLng - p.bbox.minLng) < 0.03);
    if (hitPolys.length === 0) return [];

    const midLat = (originPos.lat + destPos.lat) / 2;
    const M_PER_LAT = 111320;
    const M_PER_LNG = 111320 * Math.cos((midLat * Math.PI) / 180);

    const toXY = (pt) => ({
        x: (pt.lng - originPos.lng) * M_PER_LNG,
        y: (pt.lat - originPos.lat) * M_PER_LAT
    });
    const toLatLng = (x, y) => ({
        lat: originPos.lat + y / M_PER_LAT,
        lng: originPos.lng + x / M_PER_LNG
    });

    const destXY = toXY(destPos);
    const lineLen = Math.hypot(destXY.x, destXY.y);
    if (lineLen < 25) return [];

    const ux = destXY.x / lineLen;
    const uy = destXY.y / lineLen;
    const nx = -uy;
    const ny = ux;

    const project = (pt) => {
        const p = toXY(pt);
        return {
            t: (p.x * ux + p.y * uy) / lineLen,
            perp: p.x * nx + p.y * ny
        };
    };

    let minT = Infinity, maxT = -Infinity;
    let minPerp = Infinity, maxPerp = -Infinity;
    hitPolys.forEach(poly => {
        poly.coords.forEach(c => {
            const pr = project(c);
            if (pr.t < minT) minT = pr.t;
            if (pr.t > maxT) maxT = pr.t;
            if (pr.perp < minPerp) minPerp = pr.perp;
            if (pr.perp > maxPerp) maxPerp = pr.perp;
        });
    });

    const midT = Math.max(0.08, Math.min(0.92, (minT + maxT) / 2));
    const t1 = Math.max(0.06, Math.min(0.88, minT));
    const t2 = Math.max(0.12, Math.min(0.94, maxT));

    const sideA = [];
    const sideB = [];

    [30, 75].forEach(off => {
        const pLeft = maxPerp + off;
        const pRight = minPerp - off;
        sideA.push([toLatLng(ux * midT * lineLen + nx * pLeft, uy * midT * lineLen + ny * pLeft)]);
        sideB.push([toLatLng(ux * midT * lineLen + nx * pRight, uy * midT * lineLen + ny * pRight)]);

        if ((t2 - t1) > 0.25 && lineLen > 250 && off === 30) {
            sideA.push([
                toLatLng(ux * t1 * lineLen + nx * pLeft, uy * t1 * lineLen + ny * pLeft),
                toLatLng(ux * t2 * lineLen + nx * pLeft, uy * t2 * lineLen + ny * pLeft)
            ]);
            sideB.push([
                toLatLng(ux * t1 * lineLen + nx * pRight, uy * t1 * lineLen + ny * pRight),
                toLatLng(ux * t2 * lineLen + nx * pRight, uy * t2 * lineLen + ny * pRight)
            ]);
        }
    });

    const firstPoly = hitPolys[0];
    let fMinT = Infinity, fMaxT = -Infinity;
    let fMinPerp = Infinity, fMaxPerp = -Infinity;
    firstPoly.coords.forEach(c => {
        const pr = project(c);
        if (pr.t < fMinT) fMinT = pr.t;
        if (pr.t > fMaxT) fMaxT = pr.t;
        if (pr.perp < fMinPerp) fMinPerp = pr.perp;
        if (pr.perp > fMaxPerp) fMaxPerp = pr.perp;
    });
    const fMidT = Math.max(0.06, Math.min(0.92, (fMinT + fMaxT) / 2));
    sideA.push([toLatLng(ux * fMidT * lineLen + nx * (fMaxPerp + 30), uy * fMidT * lineLen + ny * (fMaxPerp + 30))]);
    sideB.push([toLatLng(ux * fMidT * lineLen + nx * (fMinPerp - 30), uy * fMidT * lineLen + ny * (fMinPerp - 30))]);

    const validateAndSort = (list) => {
        const valid = [];
        for (const wps of list) {
            const ok = wps.every(pt => {
                const pr = project(pt);
                if (pr.t < -0.08 || pr.t > 1.08) return false;
                return evaluatePointHazard(pt.lat, pt.lng, activeKeys).weight === 0;
            });
            if (!ok) continue;

            const sorted = [...wps].sort((a, b) => project(a).t - project(b).t);
            let len = 0;
            let prev = { x: 0, y: 0 };
            for (const pt of sorted) {
                const cur = toXY(pt);
                len += Math.hypot(cur.x - prev.x, cur.y - prev.y);
                prev = cur;
            }
            len += Math.hypot(destXY.x - prev.x, destXY.y - prev.y);
            valid.push({ wps: sorted, len });
        }
        valid.sort((a, b) => a.len - b.len);
        return valid.map(v => v.wps);
    };

    const validA = validateAndSort(sideA);
    const validB = validateAndSort(sideB);

    const picked = [];
    for (let i = 0; i < 2; i++) {
        if (validA[i]) picked.push(validA[i]);
        if (validB[i]) picked.push(validB[i]);
    }
    return picked;
}

function isSameWaypointSet(wpsA, wpsB, toleranceMeters = 30) {
    if (!wpsA || !wpsB || wpsA.length !== wpsB.length) return false;
    for (let i = 0; i < wpsA.length; i++) {
        const d = calcDistanceMeters(wpsA[i].lat, wpsA[i].lng, wpsB[i].lat, wpsB[i].lng);
        if (d > toleranceMeters) return false;
    }
    return true;
}

/**
 * 最良迂回ルートの経由地を「削る」「赤点線側へ引き寄せる」ことで余計な膨らみを短縮する
 */
function generatePruningCandidates(usedWaypoints, originPos, destPos, activeKeys) {
    if (!usedWaypoints || usedWaypoints.length === 0) return [];

    const candidates = [];

    if (usedWaypoints.length >= 2) {
        for (let i = 0; i < usedWaypoints.length; i++) {
            candidates.push(usedWaypoints.filter((_, idx) => idx !== i));
        }
    }

    const midLat = (originPos.lat + destPos.lat) / 2;
    const M_PER_LAT = 111320;
    const M_PER_LNG = 111320 * Math.cos((midLat * Math.PI) / 180);
    const destX = (destPos.lng - originPos.lng) * M_PER_LNG;
    const destY = (destPos.lat - originPos.lat) * M_PER_LAT;
    const lineLen = Math.hypot(destX, destY);

    if (lineLen >= 30) {
        const ux = destX / lineLen;
        const uy = destY / lineLen;

        [0.40, 0.65].forEach(ratio => {
            let changed = false;
            const pulled = usedWaypoints.map(wp => {
                const px = (wp.lng - originPos.lng) * M_PER_LNG;
                const py = (wp.lat - originPos.lat) * M_PER_LAT;
                const t = Math.max(0.06, Math.min(0.94, (px * ux + py * uy) / lineLen));
                const fx = ux * t * lineLen;
                const fy = uy * t * lineLen;

                const qx = px + (fx - px) * ratio;
                const qy = py + (fy - py) * ratio;
                const qLL = {
                    lat: originPos.lat + qy / M_PER_LAT,
                    lng: originPos.lng + qx / M_PER_LNG
                };

                if (evaluatePointHazard(qLL.lat, qLL.lng, activeKeys).weight === 0) {
                    changed = true;
                    return qLL;
                }
                return wp;
            });

            if (changed && !isSameWaypointSet(pulled, usedWaypoints, 20)) {
                candidates.push(pulled);
            }
        });
    }

    return candidates.slice(0, 4);
}

/**
 * 2本のルート（{lat, lng}配列）が地図上で別道路を通っているか判定する
 */
function pathsAreVisuallyDifferent(pathA, pathB, thresholdMeters = 20) {
    if (!pathA || !pathB || pathA.length < 2 || pathB.length < 2) return false;

    const checkOneWay = (src, ref) => {
        const sampleCount = Math.min(18, src.length);
        const step = (src.length - 1) / Math.max(1, sampleCount - 1);
        for (let i = 0; i < sampleCount; i++) {
            const p = src[Math.round(i * step)];
            let minDist = Infinity;
            for (let j = 0; j < ref.length; j++) {
                const d = calcDistanceMeters(p.lat, p.lng, ref[j].lat, ref[j].lng);
                if (d < minDist) minDist = d;
                if (minDist <= thresholdMeters) break;
            }
            if (minDist > thresholdMeters) return true;
        }
        return false;
    };

    return checkOneWay(pathA, pathB) || checkOneWay(pathB, pathA);
}

// =====================================================================
// ▼ 災害リスク計測・歩きにくさ評価
// =====================================================================

function scorePathAgainstHazards(pathPoints, activeKeys, collectPolygons = false) {
    if (!activeKeys || activeKeys.length === 0 || !pathPoints || pathPoints.length < 2) {
        return {
            totalRisk: 0,
            hazardDistanceMeters: 0,
            severeHazardMeters: 0,
            hitDisasters: [],
            hitPolygons: []
        };
    }

    let totalRisk = 0;
    let hazardDistanceMeters = 0;
    let severeHazardMeters = 0;
    const hitDisasters = new Set();
    const hitPolygonSet = new Set();
    const pointCheckCache = new Map();

    for (let i = 0; i < pathPoints.length - 1; i++) {
        const p1 = toLatLngLiteral(pathPoints[i]);
        const p2 = toLatLngLiteral(pathPoints[i + 1]);
        const segDist = calcDistanceMeters(p1.lat, p1.lng, p2.lat, p2.lng);
        if (segDist < 0.5) continue;

        const segments = Math.max(1, Math.min(60, Math.ceil(segDist / 15)));
        const subLen = segDist / segments;
        const dLat = p2.lat - p1.lat;
        const dLng = p2.lng - p1.lng;

        for (let s = 0; s < segments; s++) {
            const t = (s + 0.5) / segments;
            const lat = p1.lat + dLat * t;
            const lng = p1.lng + dLng * t;

            const cacheKey = `${Math.round(lat * 10000)}_${Math.round(lng * 10000)}`;
            let check = pointCheckCache.get(cacheKey);
            if (!check) {
                check = evaluatePointHazard(lat, lng, activeKeys);
                pointCheckCache.set(cacheKey, check);
            }

            if (check.weight > 0) {
                hazardDistanceMeters += subLen;
                if (check.hasSevere) {
                    severeHazardMeters += subLen;
                }
                totalRisk += (check.weight * subLen) / 20;
                check.hitDisasters.forEach(d => hitDisasters.add(d));
                if (collectPolygons) {
                    check.hitPolygons.forEach(poly => hitPolygonSet.add(poly));
                }
            }
        }
    }

    return {
        totalRisk: Math.round(totalRisk),
        hazardDistanceMeters: Math.round(hazardDistanceMeters),
        severeHazardMeters: Math.round(severeHazardMeters),
        hitDisasters: Array.from(hitDisasters),
        hitPolygons: collectPolygons ? Array.from(hitPolygonSet) : []
    };
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestDirectionsSafe(request, maxRetries = 2) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const result = await new Promise((resolve) => {
            try {
                directionsService.route(request, (response, status) => {
                    if (status === google.maps.DirectionsStatus.OK && response && response.routes) {
                        resolve({ response, status });
                    } else {
                        resolve({ response: null, status });
                    }
                });
            } catch (e) {
                resolve({ response: null, status: 'EXCEPTION' });
            }
        });

        if (result.response) {
            return result;
        }

        if ((result.status === 'UNKNOWN_ERROR' || result.status === 'OVER_QUERY_LIMIT') && attempt < maxRetries) {
            await sleep(320 * (attempt + 1));
            continue;
        }

        return result;
    }
    return { response: null, status: 'UNKNOWN_ERROR' };
}

function stripHtmlTags(html) {
    return String(html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function calcHeadingDiffDeg(h1, h2) {
    return Math.abs(((h2 - h1 + 540) % 360) - 180);
}

function getFirstSegmentHeading(path) {
    if (!path || path.length < 2) return null;
    for (let i = 1; i < path.length; i++) {
        if (google.maps.geometry.spherical.computeDistanceBetween(path[0], path[i]) >= 2) {
            return google.maps.geometry.spherical.computeHeading(path[0], path[i]);
        }
    }
    return null;
}

function getLastSegmentHeading(path) {
    if (!path || path.length < 2) return null;
    const end = path.length - 1;
    for (let i = end - 1; i >= 0; i--) {
        if (google.maps.geometry.spherical.computeDistanceBetween(path[i], path[end]) >= 2) {
            return google.maps.geometry.spherical.computeHeading(path[i], path[end]);
        }
    }
    return null;
}

function analyzeTurnsAndObstacles(route) {
    let turnCount = 0;
    let sharpTurnCount = 0;
    let stairsCount = 0;
    const stairsRegex = /(階段|歩道橋|跨線橋|陸橋|地下道|steps|stairs|footbridge|underpass)/i;

    (route.legs || []).forEach(leg => {
        const steps = leg.steps || [];
        for (let i = 0; i < steps.length; i++) {
            const step = steps[i];
            const plainInstruction = stripHtmlTags(step.instructions);

            if (stairsRegex.test(plainInstruction)) {
                stairsCount++;
            }

            if (i === 0) continue;

            const maneuver = String(step.maneuver || '');
            if (maneuver && !maneuver.includes('straight')) {
                turnCount++;
                if (maneuver.includes('sharp') || maneuver.includes('uturn')) {
                    sharpTurnCount++;
                }
            } else {
                const prevHeading = getLastSegmentHeading(steps[i - 1].path);
                const currHeading = getFirstSegmentHeading(step.path);
                if (prevHeading !== null && currHeading !== null) {
                    const diff = calcHeadingDiffDeg(prevHeading, currHeading);
                    if (diff >= 35) {
                        turnCount++;
                        if (diff >= 110) {
                            sharpTurnCount++;
                        }
                    }
                }
            }
        }
    });

    return { turnCount, sharpTurnCount, stairsCount };
}

function downsamplePathForElevation(path, maxPoints = 60) {
    if (!path || path.length <= maxPoints) return path || [];
    const sampled = [];
    const step = (path.length - 1) / (maxPoints - 1);
    for (let i = 0; i < maxPoints - 1; i++) {
        sampled.push(path[Math.round(i * step)]);
    }
    sampled.push(path[path.length - 1]);
    return sampled;
}

async function analyzeRouteElevation(route, totalDistanceMeters) {
    const unavailable = {
        available: false,
        totalAscent: 0,
        steepSegmentCount: 0
    };

    if (!elevationService || elevationApiDisabled) {
        return unavailable;
    }

    const rawPath = collectRoutePathPoints(route);
    if (rawPath.length < 2) {
        return unavailable;
    }

    const simplifiedPath = downsamplePathForElevation(rawPath, 60);
    const samples = Math.max(10, Math.min(35, Math.ceil((totalDistanceMeters || 300) / 30)));

    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                resolve(unavailable);
            }
        }, 2500);

        try {
            elevationService.getElevationAlongPath(
                { path: simplifiedPath, samples },
                (results, status) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);

                    if (status === 'OK' && Array.isArray(results) && results.length >= 2) {
                        let totalAscent = 0;
                        let steepSegmentCount = 0;

                        for (let i = 1; i < results.length; i++) {
                            const prev = results[i - 1];
                            const curr = results[i];
                            const segDist = google.maps.geometry.spherical.computeDistanceBetween(
                                prev.location,
                                curr.location
                            );
                            if (segDist < 3) continue;

                            const dh = curr.elevation - prev.elevation;
                            if (dh > 0.5) totalAscent += dh;

                            const slopePct = (Math.abs(dh) / segDist) * 100;
                            if (slopePct >= 8.0) {
                                steepSegmentCount++;
                            }
                        }

                        resolve({
                            available: true,
                            totalAscent: Math.round(totalAscent),
                            steepSegmentCount
                        });
                    } else {
                        if (status === 'REQUEST_DENIED') {
                            elevationApiDisabled = true;
                            console.info('Elevation API未有効のため、勾配判定をスキップして探索を続けます。');
                        }
                        resolve(unavailable);
                    }
                }
            );
        } catch (e) {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(unavailable);
            }
        }
    });
}

async function evaluateRouteWalkability(route, spurInfo) {
    const rawDistanceMeters = calcTotalRouteDistance(route);
    const rawDurationSeconds = calcTotalRouteDuration(route);

    // 往復（ヒゲ）を除去した場合、距離・所要時間も除去後の長さに合わせて補正する
    const distanceMeters = (spurInfo && spurInfo.cleanDistanceMeters > 0)
        ? Math.min(rawDistanceMeters, spurInfo.cleanDistanceMeters)
        : rawDistanceMeters;
    const durationSeconds = rawDistanceMeters > 0
        ? Math.round(rawDurationSeconds * (distanceMeters / rawDistanceMeters))
        : rawDurationSeconds;

    const turnObstacle = analyzeTurnsAndObstacles(route);
    const elevation = await analyzeRouteElevation(route, distanceMeters);

    const elevationPenaltyMeters = elevation.available
        ? (elevation.totalAscent * 3) + (elevation.steepSegmentCount * 40)
        : 0;
    const stairsPenaltyMeters = turnObstacle.stairsCount * 50;
    const turnPenaltyMeters = (turnObstacle.turnCount * 4) + (turnObstacle.sharpTurnCount * 2);

    return {
        distanceMeters,
        durationSeconds,
        turnCount: turnObstacle.turnCount,
        walkPenaltyMeters: elevationPenaltyMeters + stairsPenaltyMeters + turnPenaltyMeters
    };
}

function toHazardBucket(meters) {
    if (meters <= 0) return 0;
    return Math.ceil(meters / HAZARD_BUCKET_METERS);
}

/**
 * 2つのルート候補を比較する（負なら candidate が優秀）
 */
function compareRouteCandidates(candidate, currentBest, maxHardDetourMeters) {
    const candOver = candidate.walk.distanceMeters > maxHardDetourMeters;
    const bestOver = currentBest.walk.distanceMeters > maxHardDetourMeters;

    if (candOver !== bestOver) {
        return candOver ? 1 : -1;
    }

    // 重大災害エリアの通過距離を最優先で回避
    if (candidate.risk.severeHazardMeters !== currentBest.risk.severeHazardMeters) {
        return candidate.risk.severeHazardMeters - currentBest.risk.severeHazardMeters;
    }

    // 災害エリア全体の通過距離を15m単位の段階で比較（確実に迂回＋赤点線を維持）
    const candBucket = toHazardBucket(candidate.risk.hazardDistanceMeters);
    const bestBucket = toHazardBucket(currentBest.risk.hazardDistanceMeters);
    if (candBucket !== bestBucket) {
        return candBucket - bestBucket;
    }

    // 同じ安全度で距離差が80m未満なら、往復・Uターン（ヒゲ）のない綺麗なルートを優先
    const candHasSpur = candidate.spurInfo.totalSpurMeters >= SPUR_MIN_REQUERY_METERS || candidate.spurInfo.uturnCount > 0;
    const bestHasSpur = currentBest.spurInfo.totalSpurMeters >= SPUR_MIN_REQUERY_METERS || currentBest.spurInfo.uturnCount > 0;
    if (candHasSpur !== bestHasSpur && Math.abs(candidate.walk.distanceMeters - currentBest.walk.distanceMeters) < 80) {
        return candHasSpur ? 1 : -1;
    }

    // 同じ安全度なら実距離（往復除去後）が短い迂回ルートを最優先
    if (Math.abs(candidate.walk.distanceMeters - currentBest.walk.distanceMeters) >= 15) {
        return candidate.walk.distanceMeters - currentBest.walk.distanceMeters;
    }

    // ほぼ同距離なら往復長 → 坂道・階段・曲がり角が少ない方を選ぶ
    if (candidate.spurInfo.totalSpurMeters !== currentBest.spurInfo.totalSpurMeters) {
        return candidate.spurInfo.totalSpurMeters - currentBest.spurInfo.totalSpurMeters;
    }
    return candidate.walk.walkPenaltyMeters - currentBest.walk.walkPenaltyMeters;
}

// =====================================================================
// ▼ ルート計算・直接Polyline描画（白丸ドットなし）・UI表示関数群
// =====================================================================

function clearAllRoutePolylines() {
    if (recommendedRoutePolyline) {
        recommendedRoutePolyline.setMap(null);
        recommendedRoutePolyline = null;
    }
    if (normalRoutePolyline) {
        normalRoutePolyline.setMap(null);
        normalRoutePolyline = null;
    }
    if (fallbackRoutePolyline) {
        fallbackRoutePolyline.setMap(null);
        fallbackRoutePolyline = null;
    }
}

function calcTotalRouteDistance(route) {
    return (route.legs || []).reduce(
        (sum, leg) => sum + ((leg.distance && leg.distance.value) || 0),
        0
    );
}

function calcTotalRouteDuration(route) {
    return (route.legs || []).reduce(
        (sum, leg) => sum + ((leg.duration && leg.duration.value) || 0),
        0
    );
}

/**
 * 確実に安全方向へ迂回し、白丸ドット・往復（ヒゲ）を除去した最短寄りの徒歩ルートを探索する
 */
async function calculateHazardAvoidingRoute(destination, reqId) {
    const activeKeys = Array.from(selectedDisasters);
    const originLatLng = new google.maps.LatLng(currentLocation.lat, currentLocation.lng);
    const destLatLng = new google.maps.LatLng(destination.lat, destination.lng);

    const baseReq = {
        origin: originLatLng,
        destination: destLatLng,
        travelMode: google.maps.TravelMode.WALKING,
        provideRouteAlternatives: true
    };
    const baseRes = await requestDirectionsSafe(baseReq);
    if (reqId !== activeRouteRequestId) return null;

    if (!baseRes.response || !Array.isArray(baseRes.response.routes) || baseRes.response.routes.length === 0) {
        return {
            mode: 'fallback',
            normalPath: null,
            cleanPath: null,
            normalRisk: null,
            riskInfo: null,
            normalWalk: null,
            walkInfo: null,
            detourUsed: false,
            status: baseRes.status
        };
    }

    const normalRoute = baseRes.response.routes[0];
    const normalSpurInfo = detectAndRemoveSpurs(normalRoute);
    const normalPath = normalSpurInfo.cleanPath;
    const normalDistanceMeters = calcTotalRouteDistance(normalRoute);
    const normalRisk = scorePathAgainstHazards(normalPath, activeKeys, true);
    const normalWalk = await evaluateRouteWalkability(normalRoute, normalSpurInfo);
    if (reqId !== activeRouteRequestId) return null;

    const maxHardDetourMeters = Math.max(
        normalDistanceMeters + 800,
        Math.min(normalDistanceMeters * MAX_HARD_DETOUR_RATIO, normalDistanceMeters + MAX_HARD_DETOUR_EXTRA_METERS)
    );

    let bestChoice = {
        route: normalRoute,
        spurInfo: normalSpurInfo,
        cleanPath: normalPath,
        risk: normalRisk,
        walk: normalWalk,
        isWaypointDetour: false,
        usedWaypoints: null
    };

    // 1. Googleが返した別ルート候補を評価
    for (let i = 1; i < baseRes.response.routes.length; i++) {
        const altRoute = baseRes.response.routes[i];
        const altSpurInfo = detectAndRemoveSpurs(altRoute);
        const altRisk = scorePathAgainstHazards(altSpurInfo.cleanPath, activeKeys, false);
        const altWalk = await evaluateRouteWalkability(altRoute, altSpurInfo);
        if (reqId !== activeRouteRequestId) return null;

        const candidate = {
            route: altRoute,
            spurInfo: altSpurInfo,
            cleanPath: altSpurInfo.cleanPath,
            risk: altRisk,
            walk: altWalk,
            isWaypointDetour: false,
            usedWaypoints: null
        };

        if (compareRouteCandidates(candidate, bestChoice, maxHardDetourMeters) < 0) {
            bestChoice = candidate;
        }
    }

    const testedSets = [];
    const evaluateWaypointCandidate = async (wps) => {
        if (reqId !== activeRouteRequestId) return;
        if (!wps || wps.length === 0) return;
        if (testedSets.some(prev => isSameWaypointSet(prev, wps, 20))) return;
        testedSets.push(wps);

        await sleep(70);
        if (reqId !== activeRouteRequestId) return;

        const detourReq = {
            origin: originLatLng,
            destination: destLatLng,
            waypoints: wps.map(pt => ({
                location: new google.maps.LatLng(pt.lat, pt.lng),
                stopover: false
            })),
            optimizeWaypoints: false,
            travelMode: google.maps.TravelMode.WALKING
        };

        const detourRes = await requestDirectionsSafe(detourReq);
        if (reqId !== activeRouteRequestId) return;
        if (!detourRes.response || !detourRes.response.routes || detourRes.response.routes.length === 0) {
            return;
        }

        const detourRoute = detourRes.response.routes[0];
        const detourDist = calcTotalRouteDistance(detourRoute);

        if (bestChoice.walk.distanceMeters <= maxHardDetourMeters && detourDist > maxHardDetourMeters) {
            return;
        }

        const detourSpurInfo = detectAndRemoveSpurs(detourRoute);
        const detourRisk = scorePathAgainstHazards(detourSpurInfo.cleanPath, activeKeys, false);
        const detourWalk = await evaluateRouteWalkability(detourRoute, detourSpurInfo);
        if (reqId !== activeRouteRequestId) return;

        const candidate = {
            route: detourRoute,
            spurInfo: detourSpurInfo,
            cleanPath: detourSpurInfo.cleanPath,
            risk: detourRisk,
            walk: detourWalk,
            isWaypointDetour: true,
            usedWaypoints: wps
        };

        if (compareRouteCandidates(candidate, bestChoice, maxHardDetourMeters) < 0) {
            bestChoice = candidate;
        }
    };

    // 2. 通常ルートが災害エリアを通る場合、両側のタイト迂回＋厳格 A* 探索で最短安全な迂回ルートを探す
    if (activeKeys.length > 0 && normalRisk.hazardDistanceMeters > 0) {
        const waypointQueue = [];

        const tightEdgeSets = generateTightEdgeBypassCandidates(normalRisk, activeKeys, currentLocation, destination);
        tightEdgeSets.forEach(wps => waypointQueue.push(wps));

        const aStarAuto = findAStarDetourWaypoints(currentLocation, destination, activeKeys, {
            bufferMeters: 15,
            blockSide: null,
            maxWaypoints: 3
        });
        if (aStarAuto) waypointQueue.push(aStarAuto);

        const aStarRight = findAStarDetourWaypoints(currentLocation, destination, activeKeys, {
            bufferMeters: 20,
            blockSide: 'left',
            maxWaypoints: 3
        });
        if (aStarRight) waypointQueue.push(aStarRight);

        const aStarLeft = findAStarDetourWaypoints(currentLocation, destination, activeKeys, {
            bufferMeters: 20,
            blockSide: 'right',
            maxWaypoints: 3
        });
        if (aStarLeft) waypointQueue.push(aStarLeft);

        for (const wps of waypointQueue) {
            if (reqId !== activeRouteRequestId) return null;
            await evaluateWaypointCandidate(wps);
        }

        // 3. 採用した迂回経由地を「削る」「赤点線側へ引き寄せる」ことで距離をさらに縮める
        if (bestChoice.isWaypointDetour && bestChoice.usedWaypoints) {
            const pruneQueue = generatePruningCandidates(
                bestChoice.usedWaypoints,
                currentLocation,
                destination,
                activeKeys
            );
            for (const wps of pruneQueue) {
                if (reqId !== activeRouteRequestId) return null;
                await evaluateWaypointCandidate(wps);
            }
        }

        // 4. まだ往復（ヒゲ状の寄り道）が残っていれば、交差点側へ経由地を修正して再検索する
        if (
            bestChoice.isWaypointDetour &&
            bestChoice.usedWaypoints &&
            bestChoice.spurInfo.totalSpurMeters >= SPUR_MIN_REQUERY_METERS
        ) {
            const fixSets = generateSpurFixWaypointSets(
                bestChoice.usedWaypoints,
                bestChoice.spurInfo.removedSpurs,
                activeKeys
            );
            for (const wps of fixSets) {
                if (reqId !== activeRouteRequestId) return null;
                await evaluateWaypointCandidate(wps);
            }
        }
    }

    if (reqId !== activeRouteRequestId) return null;

    const diffMeters = Math.abs(bestChoice.walk.distanceMeters - normalWalk.distanceMeters);
    const pathDiffers = pathsAreVisuallyDifferent(bestChoice.cleanPath, normalPath, 20);
    const detourUsed =
        (bestChoice.isWaypointDetour || bestChoice.route !== normalRoute) &&
        (pathDiffers || diffMeters > 10 || bestChoice.risk.hazardDistanceMeters !== normalRisk.hazardDistanceMeters);

    return {
        mode: detourUsed ? 'detour' : 'normal',
        normalPath,
        cleanPath: bestChoice.cleanPath,
        normalRisk,
        riskInfo: bestChoice.risk,
        normalWalk,
        walkInfo: bestChoice.walk,
        detourUsed,
        status: baseRes.status
    };
}

/**
 * 計算されたルートをPolylineで直接描画する（経由地の白丸ドットや重複A/Bピンは一切表示しない）
 */
function displayRouteResult(result, shelter) {
    const routeDetailsElement = document.getElementById('route-details');
    clearAllRoutePolylines();

    // Directions APIが一時障害などで失敗した場合は直線ラインをフォールバック表示
    if (!result || result.mode === 'fallback' || !result.cleanPath || result.cleanPath.length < 2) {
        fallbackRoutePolyline = new google.maps.Polyline({
            path: [
                { lat: currentLocation.lat, lng: currentLocation.lng },
                { lat: shelter.lat, lng: shelter.lng }
            ],
            strokeColor: '#FF5722',
            strokeOpacity: 0.9,
            strokeWeight: 4,
            map: map,
            zIndex: 8
        });

        if (routeDetailsElement) {
            const statusText = escapeHtml((result && result.status) || 'UNKNOWN_ERROR');
            routeDetailsElement.innerHTML = `<span style="color: #D32F2F;">ルートAPIの取得に失敗したため直線方向を表示しています（状態: ${statusText}）</span>`;
        }
        return;
    }

    // 迂回・別経路が採用された場合は「通常の最短ルート」を赤点線で下に重ねて比較表示
    if (result.detourUsed && result.normalPath && result.normalPath.length > 1) {
        normalRoutePolyline = new google.maps.Polyline({
            path: result.normalPath,
            strokeOpacity: 0,
            icons: [{
                icon: {
                    path: 'M 0,-1 0,1',
                    strokeOpacity: 0.9,
                    strokeColor: '#D32F2F',
                    scale: 3
                },
                offset: '0',
                repeat: '12px'
            }],
            map: map,
            zIndex: 6
        });
    }

    // 推奨ルートを青実線で描画（白丸ドットなし・往復ヒゲ除去済み）
    recommendedRoutePolyline = new google.maps.Polyline({
        path: result.cleanPath,
        strokeColor: '#1976D2',
        strokeWeight: 6,
        strokeOpacity: 0.88,
        map: map,
        zIndex: 10
    });

    // ルート全体がきれいに収まるように地図の表示範囲を自動調整
    const bounds = new google.maps.LatLngBounds();
    bounds.extend({ lat: currentLocation.lat, lng: currentLocation.lng });
    bounds.extend({ lat: shelter.lat, lng: shelter.lng });
    result.cleanPath.forEach(pt => bounds.extend(pt));
    if (result.detourUsed && result.normalPath) {
        result.normalPath.forEach(pt => bounds.extend(pt));
    }
    map.fitBounds(bounds, 48);

    if (!routeDetailsElement) return;

    const distKm = (result.walkInfo.distanceMeters / 1000).toFixed(2);
    const durationMin = Math.max(1, Math.round(result.walkInfo.durationSeconds / 60));

    if (selectedDisasters.size === 0) {
        if (result.detourUsed && result.normalWalk) {
            routeDetailsElement.innerHTML =
                `<span style="color: #1976D2;">歩きやすいルート（青実線）：約 ${distKm} km（徒歩 約${durationMin}分）</span><br>` +
                `<span style="font-size: 0.85em; color: #D32F2F;">※ 赤点線が最短ルート（約 ${(result.normalWalk.distanceMeters / 1000).toFixed(2)} km）</span>`;
        } else {
            routeDetailsElement.innerHTML =
                `<span style="color: #1976D2;">徒歩ルート：約 ${distKm} km（徒歩 約${durationMin}分）</span>`;
        }
    } else if (result.detourUsed && result.normalRisk && result.normalRisk.hazardDistanceMeters > 0) {
        const avoidedNames = (result.normalRisk.hitDisasters || [])
            .map(k => DISASTER_LABELS[k] || k)
            .join('・');
        const remainNote = (result.riskInfo && result.riskInfo.hazardDistanceMeters > 0)
            ? '（一部やむを得ず通過）'
            : '';
        routeDetailsElement.innerHTML =
            `<span style="color: #1976D2;">迂回ルート（青実線）：約 ${distKm} km（徒歩 約${durationMin}分）${remainNote}</span><br>` +
            `<span style="font-size: 0.85em; color: #D32F2F;">※ 赤点線が通常ルート（${escapeHtml(avoidedNames || '災害')}エリアを通過 / 約 ${(result.normalWalk.distanceMeters / 1000).toFixed(2)} km）</span>`;
    } else if (result.riskInfo && result.riskInfo.hazardDistanceMeters === 0) {
        if (result.detourUsed && result.normalWalk) {
            routeDetailsElement.innerHTML =
                `<span style="color: #2E7D32;">安全で歩きやすいルート（青実線）：約 ${distKm} km（徒歩 約${durationMin}分）</span><br>` +
                `<span style="font-size: 0.85em; color: #D32F2F;">※ 赤点線が最短ルート（約 ${(result.normalWalk.distanceMeters / 1000).toFixed(2)} km）</span>`;
        } else {
            routeDetailsElement.innerHTML =
                `<span style="color: #2E7D32;">安全ルート：約 ${distKm} km（徒歩 約${durationMin}分）— 選択中の災害エリアを通りません</span>`;
        }
    } else {
        const hitNames = ((result.riskInfo && result.riskInfo.hitDisasters) || [])
            .map(k => DISASTER_LABELS[k] || k)
            .join('・');
        routeDetailsElement.innerHTML =
            `<span style="color: #E65100;">推奨ルート：約 ${distKm} km（徒歩 約${durationMin}分）※一部 ${escapeHtml(hitNames || '災害')}エリアを通過（安全な別経路なし）</span>`;
    }
}