# @mapconductor/js-marker-clustering

The framework-independent half of the MapConductor marker-clustering extension:
`MarkerClusterStrategy` (grid-based greedy merge, zoom/pan animation, spiderfy),
its planner, builder, geometry and render scheduler, and the debug hull polygons.
UI bindings add only `MarkerClusterGroup` on top: `@mapconductor/vue-marker-clustering`
today, `react-marker-clustering` later (see `../VUE_PORT.md`).

Moved out of react-marker-clustering without behaviour changes (`src/` and
`test/` are byte-identical apart from `index.ts`, which also exports
`buildHullPolygonStates` and the `MarkerClusterIconOptions` type for the
bindings). Until react-marker-clustering is switched over, the same code exists
in both places: fix bugs in both.

Apps do not install this directly; it comes with the binding package.

```shell
npm run build   # tsup
npm test        # 70 node:test cases, no DOM needed
```
