import { renderFeatureVideo, resolveFeatureVideo } from '../lib/feature-videos.mjs';

// Keep these IDs aligned with tools/setup-videos/scenarios/registry.mjs.
// The docs build runs independently of the recording tools and their dependencies.
const scenarioIds = new Set([
	'FV-01', 'FV-03', 'FV-04', 'FV-05', 'FV-08', 'FV-11', 'FV-12', 'FV-13', 'FV-38', 'FV-40',
]);

export default function remarkFeatureVideo() {
	return (tree, file) => {
		let used = false;
		function transform(parent) {
			parent.children = parent.children.flatMap((node) => {
				if (node.type !== 'leafDirective' || node.name !== 'feature-video') {
					if (node.children) transform(node);
					return [node];
				}
				const id = node.attributes?.id;
				if (!scenarioIds.has(id)) file.fail(`Unknown feature video ID "${id ?? ''}".`, node);
				// The shared player uses fixed element IDs.
				if (used) file.fail('Only one feature video is allowed per page.', node);
				used = true;

				const entry = resolveFeatureVideo(id);
				return entry ? [{ type: 'html', value: renderFeatureVideo(entry) }] : [];
			});
		}
		transform(tree);
	};
}
