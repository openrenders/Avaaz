let icons_cache = {}

async function get_icon ( name ) {
	if ( !icons_cache[ name ] ) {
		icons_cache[ name ] = fetch( 'icons/' + name + '.svg' )
			.then( response => {
				if ( !response.ok )
					throw new Error( `Failed to load icon: ${name}` )

				return response.text()
			})
			.catch( error => {
				delete icons_cache[ name ]
				console.warn( error )
				return null
			})
	}

	let svg = await icons_cache[ name ]

	if ( !svg )
		return document.createTextNode( name )

	let element = new DOMParser()
		.parseFromString( svg, 'image/svg+xml' )
		.documentElement

	return document.importNode( element, true )
}

let ui_components = {} // this caches the elements themselves
async function get_ui_component ( name ) {
	if ( ! ui_components[ name ] ) {
		ui_components[ name ] = get_icon( name )
	}

	return ui_components[ name ]
}