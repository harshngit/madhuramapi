const swaggerJsdoc = require("swagger-jsdoc");


const options = {
	definition: {
		openapi: "3.0.0",
		info: {
			title: "Madhuram API",
			version: "1.0.0",
			description: "Full api list",
		},
		servers: [
			{
				url: "http://localhost:3000",
				description: "Local server",
			},
			{
				url: "https://api.madhuram.enterprises",
				description: "Production server",
			},
		],
		components: {
			// Used by endpoints that require a login token (e.g. /api/location).
			// No global "security" is set, so other endpoints are unaffected.
			securitySchemes: {
				bearerAuth: {
					type: "http",
					scheme: "bearer",
					bearerFormat: "JWT",
				},
			},
		},
	},
	apis: ["./src/routes/*.js"], // it will read swagger comments from route files
};

module.exports = swaggerJsdoc(options);
