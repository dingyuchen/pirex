export default {
	meta: { name: "pirex" },
	rules: {
		"no-catch": {
			create(context) {
				return {
					CatchClause(node) {
						context.report({ node, message: "Use Effect instead of try/catch." });
					},
				};
			},
		},
	},
};
