import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
    createGeoPoint,
    createGeoRectBounds,
    createMapCameraPosition,
    createMarkerState,
} from '@mapconductor/js-sdk-core';
import { buildSources } from './buildSources.mjs';

// MarkerClusterStrategy を、地図の代わりに記録だけする偽レンダラーで動かす。
// マーカー投入 → カメラ更新 → 再クラスタ → レンダラーへの追加・削除、という
// 一連の段取りと、クラスタマーカーのクリック配線・周回数・clear を確かめる。
const { strategy: { MarkerClusterStrategy } } = await buildSources({ strategy: 'src/MarkerClusterStrategy.ts' });

const p = (latitude, longitude) => createGeoPoint({ latitude, longitude });
const marker = (id, latitude, longitude) => createMarkerState({ id, position: p(latitude, longitude) });
const bounds = (s, w, n, e) => createGeoRectBounds({ southWest: p(s, w), northEast: p(n, e) });
const VIEW = bounds(-1, -1, 1, 1);
const camera = (zoom, region = VIEW) =>
    createMapCameraPosition({ position: p(0, 0), zoom, visibleRegion: { bounds: region } });

/** 地図の代わり。描かれているマーカーの ID 集合と呼び出し履歴だけを持つ。 */
function fakeRenderer() {
    const shown = new Map();
    const log = [];
    return {
        shown,
        log,
        animateStartListener: null,
        animateEndListener: null,
        animationOverlayHost: null,
        async onAdd(params) {
            log.push(['add', params.map((d) => d.state.id)]);
            return params.map((d) => {
                assert.ok(d.bitmapIcon, `${d.state.id} has a bitmap icon`);
                const actual = { id: d.state.id };
                shown.set(d.state.id, actual);
                return actual;
            });
        },
        async onChange(params) {
            log.push(['change', params.map((d) => d.current.state.id)]);
            return params.map((d) => d.prev.marker);
        },
        async onRemove(entities) {
            log.push(['remove', entities.map((e) => e.state.id)]);
            for (const e of entities) shown.delete(e.state.id);
        },
        async onAnimate() {},
        async onPostProcess() {},
        setMarkerVisible() {},
    };
}

async function until(predicate, label, timeoutMs = 1000) {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for ${label}`);
        await sleep(2);
    }
}

const fixture = () => [
    marker('a1', 0, 0), marker('a2', 0.002, 0), marker('a3', 0, 0.002),
    marker('b1', 0.5, 0.5),
    marker('out', 5, 5),
];
const ids = (renderer) => [...renderer.shown.keys()].sort();
const clusterIdOf = (renderer) => [...renderer.shown.keys()].find((id) => id.startsWith('cluster_'));

test('カメラが来るまでは描かず、来たらクラスタと単独マーカーを描く', async () => {
    const strategy = new MarkerClusterStrategy({ cameraIdleDebounceMillis: 0 });
    const renderer = fakeRenderer();
    assert.equal(await strategy.onAdd({ data: fixture(), viewport: VIEW, renderer }), true);
    assert.equal(strategy.hasSourceMarker('a1'), true);
    assert.equal(strategy.hasSourceMarker('zzz'), false);
    await sleep(10);
    assert.equal(renderer.log.length, 0, 'カメラ未到着');

    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => renderer.shown.size > 0, 'first render');
    const clusterId = clusterIdOf(renderer);
    assert.match(clusterId, /^cluster_10_/);
    assert.deepEqual(ids(renderer), ['b1', clusterId].sort(), '範囲外の out は描かない');

    const debug = strategy.debugInfoFlow.value;
    assert.equal(debug.length, 1);
    assert.equal(debug[0].id, clusterId);
    assert.equal(debug[0].count, 3);
    assert.equal(debug[0].hullPoints.length, 3);
});

test('クラスタマーカーは extra にメンバーを持ち、クリックで onClusterClick へ渡る', async () => {
    const clicked = [];
    const strategy = new MarkerClusterStrategy({
        cameraIdleDebounceMillis: 0,
        onClusterClick: (cluster) => clicked.push(cluster),
    });
    const renderer = fakeRenderer();
    await strategy.onAdd({ data: fixture(), viewport: VIEW, renderer });
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => clusterIdOf(renderer), 'cluster');

    const entity = strategy.markerManager.allEntities().find((e) => e.state.id === clusterIdOf(renderer));
    const cluster = entity.state.extra;
    assert.equal(cluster.count, 3);
    assert.deepEqual([...cluster.markerIds].sort(), ['a1', 'a2', 'a3']);
    assert.equal(entity.state.clickable, true);
    assert.equal(entity.state.draggable, false);
    entity.state.onClick?.(entity.state);
    assert.equal(clicked.length, 1);
    assert.equal(clicked[0], cluster);
});

test('onClusterClick も spiderfy も無ければクラスタマーカーはクリック不可', async () => {
    const strategy = new MarkerClusterStrategy({ cameraIdleDebounceMillis: 0 });
    const renderer = fakeRenderer();
    await strategy.onAdd({ data: fixture(), viewport: VIEW, renderer });
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => clusterIdOf(renderer), 'cluster');
    const entity = strategy.markerManager.allEntities().find((e) => e.state.id.startsWith('cluster_'));
    assert.equal(entity.state.clickable, false);
    assert.equal(entity.state.onClick ?? null, null);
});

test('データの差し替えで消えたマーカーはレンダラーから外れる', async () => {
    const strategy = new MarkerClusterStrategy({ cameraIdleDebounceMillis: 0 });
    const renderer = fakeRenderer();
    await strategy.onAdd({ data: fixture(), viewport: VIEW, renderer });
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => renderer.shown.has('b1'), 'b1 shown');

    // a3 と b1 を外す → a1, a2 だけでは minClusterSize(3) に届かず単独に戻る。
    await strategy.onAdd({ data: [marker('a1', 0, 0), marker('a2', 0.002, 0)], viewport: VIEW, renderer });
    await until(() => !renderer.shown.has('b1'), 'b1 removed');
    await until(() => renderer.shown.has('a1'), 'a1 shown');
    assert.deepEqual(ids(renderer), ['a1', 'a2']);
    assert.equal(strategy.hasSourceMarker('b1'), false);
    assert.deepEqual(strategy.debugInfoFlow.value, []);
});

test('ズームインで分かれるとクラスタは消えメンバーが個別に出る、周回数も進む', async () => {
    const turns = [];
    const strategy = new MarkerClusterStrategy({
        cameraIdleDebounceMillis: 0,
        clusterIconProviderWithTurn: (count, turn) => {
            turns.push([count, turn]);
            return null; // null なら clusterIconProvider（既定アイコン）へ落ちる
        },
    });
    const renderer = fakeRenderer();
    await strategy.onAdd({ data: fixture(), viewport: VIEW, renderer });
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => clusterIdOf(renderer), 'cluster at z10');
    assert.deepEqual(turns, [[3, 1]]);

    // z18 では 0.002 度 ≒ 数百 px 離れるのでクラスタにならない。
    await strategy.onCameraChanged(camera(18, bounds(-0.01, -0.01, 0.01, 0.01)), renderer);
    await until(() => renderer.shown.has('a1'), 'members at z18');
    assert.equal(clusterIdOf(renderer), undefined);
    assert.deepEqual(ids(renderer), ['a1', 'a2', 'a3']);

    // z10 → z18 → z10 とズームが 2 回変わったので、周回数は 3。
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => clusterIdOf(renderer), 'cluster again');
    assert.deepEqual(turns.at(-1), [3, 3]);
});

test('同じビューポートでの再クラスタは前回の割り当てを再利用し、出し入れしない', async () => {
    const strategy = new MarkerClusterStrategy({ cameraIdleDebounceMillis: 0 });
    const renderer = fakeRenderer();
    await strategy.onAdd({ data: fixture(), viewport: VIEW, renderer });
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => renderer.shown.size > 0, 'first render');
    await sleep(10);
    const before = renderer.log.length;
    strategy.forceRender();
    await strategy.onCameraChanged(camera(10), renderer);
    await sleep(20);
    const after = renderer.log.slice(before).filter(([kind]) => kind !== 'change');
    assert.deepEqual(after, []);
});

test('ビューポート外（+20% の余白の外）に出たマーカーは外し、範囲内だけで組み直す', async () => {
    const strategy = new MarkerClusterStrategy({ cameraIdleDebounceMillis: 0 });
    const renderer = fakeRenderer();
    await strategy.onAdd({ data: fixture(), viewport: VIEW, renderer });
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => renderer.shown.size > 0, 'first render');

    // a1 (0,0) だけが入る狭い範囲。a2 / a3 は 0.002 度先で余白を含めても外。
    await strategy.onCameraChanged(camera(10, bounds(-0.001, -0.001, 0.001, 0.001)), renderer);
    await until(() => renderer.shown.has('a1'), 'a1 alone');
    assert.deepEqual(ids(renderer), ['a1']);
    assert.deepEqual(strategy.debugInfoFlow.value, []);
});

test('onUpdate: 位置が変われば再クラスタ、外れたメンバーは単独で出る', async () => {
    const strategy = new MarkerClusterStrategy({ cameraIdleDebounceMillis: 0 });
    const renderer = fakeRenderer();
    const states = fixture();
    await strategy.onAdd({ data: states, viewport: VIEW, renderer });
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => clusterIdOf(renderer), 'cluster');

    await strategy.onUpdate({ state: marker('a3', -0.5, 0.5), viewport: VIEW, renderer });
    await until(() => renderer.shown.has('a3'), 'a3 alone');
    assert.equal(clusterIdOf(renderer), undefined);
    assert.deepEqual(ids(renderer), ['a1', 'a2', 'a3', 'b1']);
});

test('clear: 元データ・デバッグ情報・描画済みの記憶を捨てる', async () => {
    const strategy = new MarkerClusterStrategy({ cameraIdleDebounceMillis: 0 });
    const renderer = fakeRenderer();
    await strategy.onAdd({ data: fixture(), viewport: VIEW, renderer });
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => strategy.debugInfoFlow.value.length === 1, 'debug info');

    strategy.clear();
    assert.equal(strategy.hasSourceMarker('a1'), false);
    assert.deepEqual(strategy.debugInfoFlow.value, []);
    assert.equal(strategy.markerManager.allEntities().length, 0);
    assert.deepEqual(strategy.spiderfyLegsFlow.value, []);
});

test('onUpdate が続けて大量に来ても、再クラスタは 1 件ごとではなくまとめて走る', async () => {
    // 共有 ImageIcon の画像が届くと全マーカーの fingerprint が一斉に変わり、
    // StrategyMarkerController.update が 1 件ずつ順に onUpdate を呼ぶ。
    // 1 件ごとに再クラスタしていたため、24,526 件の郵便局で Leaflet が 50 秒以上止まった。
    const strategy = new MarkerClusterStrategy({ cameraIdleDebounceMillis: 0 });
    const renderer = fakeRenderer();
    const states = Array.from({ length: 200 }, (_, i) => marker(`m${i}`, (i % 20) * 0.01, Math.floor(i / 20) * 0.01));
    await strategy.onAdd({ data: states, viewport: VIEW, renderer });
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => clusterIdOf(renderer), 'cluster');

    const planner = strategy.components.planner;
    const plan = planner.plan.bind(planner);
    let plans = 0;
    planner.plan = (input) => { plans++; return plan(input); };

    for (const state of states) {
        state.position = p(state.position.latitude + 0.0001, state.position.longitude);
        await strategy.onUpdate({ state, viewport: VIEW, renderer });
    }
    await sleep(50);
    assert.ok(plans >= 1, 'the edits are clustered');
    assert.equal(plans, 1, `re-clustered ${plans} times for ${states.length} edits`);
});

test('ズームのアニメーションが同じカメラで追い越されても、マーカーは描かれたまま残る', async () => {
    // Wheel zoom: the render for the new zoom starts its transition animation,
    // then the map reports the same camera again (the move end after the last
    // move, or React re-reading the camera on a re-render). That bumps the token
    // and stops the animation, which takes its half-placed markers down. The
    // render used to be committed anyway, so the next render at the same zoom
    // found its area covered and nothing to do, and the map stayed empty.
    const strategy = new MarkerClusterStrategy({
        cameraIdleDebounceMillis: 0,
        enableZoomAnimation: true,
        zoomAnimationDurationMillis: 200,
    });
    const renderer = fakeRenderer();
    // Markers fill the view and beyond, as on a real map: the planned coverage
    // then contains the view, which is what lets a render be skipped. Dense
    // enough to cluster at zoom 10 and to cluster differently at zoom 12.
    const view = bounds(-0.1, -0.1, 0.1, 0.1);
    const grid = [];
    for (let i = 0; i < 31; i++) {
        for (let j = 0; j < 31; j++) grid.push(marker(`g${i}_${j}`, -0.15 + i * 0.01, -0.15 + j * 0.01));
    }
    await strategy.onAdd({ data: grid, viewport: view, renderer });
    await strategy.onCameraChanged(camera(10, view), renderer);
    await until(() => renderer.shown.size > 0, 'first render');

    // Zoom in over the same area.
    const zoomed = camera(12, view);
    await strategy.onCameraChanged(zoomed, renderer);
    // Mid-animation, the same camera arrives again.
    await until(() => renderer.log.some(([op]) => op === 'change'), 'animation started', 3000);
    await strategy.onCameraChanged(zoomed, renderer);

    await sleep(1500);
    assert.ok(renderer.shown.size > 0, `markers shown after the superseded animation (${renderer.shown.size})`);
});

test('ズームの変わった再クラスタが描く前に追い越されても、次の回で描き直す', async () => {
    // Tap a cluster, then pan slightly while the map zooms in: the render for
    // the new zoom records the zoom as it starts, then gets superseded before it
    // draws (here while waiting for prepareExpand). The next render at the same
    // zoom saw "no zoom change", its viewport fit inside the wider coverage of
    // the plan committed at the old zoom, and it skipped. cleanupStaleMarkers
    // had already taken the old zoom's clusters down, so the map stayed empty.
    let prepareCalls = 0;
    const strategy = new MarkerClusterStrategy({
        cameraIdleDebounceMillis: 0,
        prepareExpand: async () => {
            prepareCalls++;
            await sleep(300);
        },
    });
    const renderer = fakeRenderer();
    const view = bounds(-0.1, -0.1, 0.1, 0.1);
    const grid = [];
    for (let i = 0; i < 31; i++) {
        for (let j = 0; j < 31; j++) grid.push(marker(`g${i}_${j}`, -0.15 + i * 0.01, -0.15 + j * 0.01));
    }
    await strategy.onAdd({ data: grid, viewport: view, renderer });
    await strategy.onCameraChanged(camera(10, view), renderer);
    await until(() => renderer.shown.size > 0, 'first render');

    // Zoom in far enough that members come out as single markers.
    const zoomed = camera(14, view);
    await strategy.onCameraChanged(zoomed, renderer);
    await until(() => prepareCalls > 0, 'waiting for prepareExpand', 3000);
    // While it waits, the camera arrives again at the same zoom.
    await strategy.onCameraChanged(zoomed, renderer);

    await sleep(1500);
    assert.ok(renderer.shown.size > 0, `markers shown after the superseded render (${renderer.shown.size})`);
});

/** `ImageIcon(url)` の代わり: 画像が届くまでは空、届くとハッシュが変わる。 */
function loadingIcon() {
    let ready = false;
    const listeners = [];
    return {
        get ready() { return ready; },
        onceImageSettled(listener) {
            if (ready) return false;
            listeners.push(listener);
            return true;
        },
        settle() {
            ready = true;
            listeners.splice(0).forEach((listener) => listener());
        },
        hashCode() { return ready ? 2 : 1; },
        toBitmapIcon() { return { ready }; },
    };
}

test('画像を読み込み中のクラスタアイコンは、描いている最中に届いても、カメラを動かさずに画像入りで描き直す', async () => {
    const icon = loadingIcon();
    const strategy = new MarkerClusterStrategy({ cameraIdleDebounceMillis: 0, clusterIconProvider: () => icon });
    const renderer = fakeRenderer();
    const drawn = [];
    const onAdd = renderer.onAdd.bind(renderer);
    renderer.onAdd = async (params) => {
        drawn.push(...params.filter((d) => d.state.id.startsWith('cluster_')).map((d) => d.bitmapIcon.ready));
        // The image arrives while the map adds the marker.
        await sleep(5);
        icon.settle();
        return onAdd(params);
    };
    const onChange = renderer.onChange.bind(renderer);
    renderer.onChange = async (params) => {
        drawn.push(...params.filter((d) => d.current.state.id.startsWith('cluster_')).map((d) => d.bitmapIcon.ready));
        return onChange(params);
    };
    await strategy.onAdd({ data: fixture(), viewport: VIEW, renderer });
    await strategy.onCameraChanged(camera(10), renderer);
    await until(() => drawn.includes(true), 'the cluster drawn again with its image');
    assert.deepEqual(drawn, [false, true], 'drawn blank first, then with the image (no camera move)');
});
