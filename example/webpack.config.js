const fs = require('fs');
const path = require('path');
const CopyWebpackPlugin = require('copy-webpack-plugin');

const appDirectory = path.resolve(__dirname);
const compileNodeModules = [
  'react-native-web',
  'react-native-nitro-sound',
  '@react-native-community/slider',
].map((moduleName) => path.resolve(appDirectory, `node_modules/${moduleName}`));

const babelLoaderConfiguration = {
  test: /\.(js|jsx|ts|tsx)$/,
  include: [
    path.resolve(appDirectory, 'index.web.js'),
    path.resolve(appDirectory, 'src'),
    path.resolve(appDirectory, '../src'),
    path.resolve(appDirectory, '../lib'),
    ...compileNodeModules,
  ],
  use: {
    loader: 'babel-loader',
    options: {
      cacheDirectory: false,
      cacheCompression: false,
      // lib/module is native ESM ("type": "module"). Keep import/export for
      // webpack; rewriting them to require() leaves `require` undefined in
      // an ES module at runtime (#856).
      presets: [
        ['@react-native/babel-preset', { disableImportExportTransform: true }],
      ],
      plugins: ['react-native-web'],
    },
  },
  resolve: {
    fullySpecified: false,
  },
};

const imageLoaderConfiguration = {
  test: /\.(gif|jpe?g|png|svg)$/,
  use: {
    loader: 'url-loader',
    options: {
      name: '[name].[ext]',
    },
  },
};

// Writes public/index.html to the output with the entry scripts added. It
// replaces html-webpack-plugin, whose pretty-error dependency pins css-what and
// domutils versions that have security advisories and no patch (#896).
class IndexHtmlPlugin {
  constructor(template) {
    this.template = template;
  }

  apply(compiler) {
    const { Compilation, WebpackError, sources } = compiler.webpack;
    const name = 'IndexHtmlPlugin';
    compiler.hooks.thisCompilation.tap(name, (compilation) => {
      compilation.fileDependencies.add(this.template);
      compilation.hooks.processAssets.tap(
        // Before webpack finalizes [contenthash], so it updates the names here.
        { name, stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_INLINE },
        () => {
          const { publicPath } = compilation.outputOptions;
          const scripts = [...compilation.entrypoints.values()]
            .flatMap((entrypoint) => entrypoint.getFiles())
            .filter(
              (file) =>
                file.endsWith('.js') &&
                !compilation.getAsset(file)?.info.hotModuleReplacement
            )
            .map((file) => `<script defer src="${publicPath}${file}"></script>`)
            .join('');
          let html;
          try {
            html = fs.readFileSync(this.template, 'utf8');
            if (!html.includes('</head>')) {
              throw new Error(`${this.template} has no </head>`);
            }
          } catch (error) {
            // Reported instead of thrown, which would end watch mode.
            compilation.errors.push(
              new WebpackError(`${name}: ${error.message}`)
            );
            return;
          }
          compilation.emitAsset(
            'index.html',
            new sources.RawSource(
              html.replace('</head>', () => `${scripts}</head>`)
            )
          );
        }
      );
    });
  }
}

module.exports = {
  entry: path.resolve(appDirectory, 'index.web.js'),
  output: {
    filename: 'bundle.[contenthash].js',
    path: path.resolve(appDirectory, 'dist'),
    clean: true,
    // Use relative paths so GitHub Pages under /<repo>/ works
    publicPath: './',
  },
  cache: false,
  module: {
    rules: [babelLoaderConfiguration, imageLoaderConfiguration],
  },
  resolve: {
    extensions: [
      '.web.tsx',
      '.web.ts',
      '.web.jsx',
      '.web.js',
      '.tsx',
      '.ts',
      '.jsx',
      '.js',
    ],
    alias: {
      // Force a single React/DOM instance from the example app to avoid hook errors
      'react': path.resolve(__dirname, 'node_modules/react'),
      'react-dom': path.resolve(__dirname, 'node_modules/react-dom'),
      'react/jsx-runtime': path.resolve(
        __dirname,
        'node_modules/react/jsx-runtime.js'
      ),
      'react-native$': 'react-native-web',
      'react-native-nitro-modules': path.resolve(
        __dirname,
        'node_modules/react-native-nitro-modules/lib/module/index.web.js'
      ),
      'react-native-nitro-sound': path.resolve(
        __dirname,
        '../lib/module/index.web.js'
      ),
    },
  },
  plugins: [
    new IndexHtmlPlugin(path.resolve(appDirectory, 'public/index.html')),
    // Copy static assets from public to dist (excluding index.html handled by IndexHtmlPlugin)
    new CopyWebpackPlugin({
      patterns: [
        {
          from: path.resolve(appDirectory, 'public'),
          to: path.resolve(appDirectory, 'dist'),
          filter: (resourcePath) => !resourcePath.endsWith('index.html'),
        },
      ],
    }),
  ],
  devServer: {
    static: {
      directory: path.resolve(appDirectory, 'public'),
    },
    hot: true,
    open: true,
  },
};
