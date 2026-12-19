import marimo

__generated_with = '0.23.8'
app = marimo.App(width='medium', app_title='Duration and date analysis')

with app.setup:
    import marimo as mo
    import pandas as pd

    from bulletjournal.datasets import Dataset
    from bulletjournal.runtime import artifacts, assets


@app.cell
def _():
    mo.md("""
    # Movie duration and release date analysis

    This notebook analyzes the movie dataset and produces visualizations for
    runtimes, release dates, yearly trends, and long-form outliers.

    **Input:** `movies`, the prepared movie Dataset.

    **Outputs:** Runtime and release-date charts for the analysis dashboard.
    """)
    return


@app.cell
def _():
    movies = artifacts.pull(
        name='movies',
        data_type=Dataset,
        description='Movie dataset.',
    )
    movies_df = movies.df
    runtime_unit = movies.columns['duration'].annotations['metadata']['unit']
    return movies_df, runtime_unit


@app.cell
def _(movies_df, runtime_unit):
    short_movies_df = movies_df.loc[movies_df['duration'] < 180, ['duration', 'language']].copy()
    english_listed = short_movies_df.pop('language').map(
        lambda languages: isinstance(languages, list) and 'English' in languages
    )
    short_movies_df['language_group'] = english_listed.map({True: 'English', False: 'Non-English'})
    duration_hist = assets.Histogram(
        short_movies_df,
        x='duration',
        group='language_group',
        group_order=['English', 'Non-English'],
        color={'English': '#14b8a6', 'Non-English': '#f59e0b'},
        x_axis={'label': f'Runtime ({runtime_unit})'},
        highlights=[
            {
                'kind': 'range',
                'column': 'duration',
                'upper': 79,
                'highlight_color': '#22c55e',
                'highlight_scope': 'cell',
            },
            {
                'kind': 'range',
                'column': 'duration',
                'lower': 80,
                'upper': 100,
                'highlight_color': '#eab308',
                'highlight_scope': 'cell',
            },
            {
                'kind': 'range',
                'column': 'duration',
                'lower': 100,
                'upper': 120,
                'highlight_color': '#f97316',
                'highlight_scope': 'cell',
            },
            {
                'kind': 'range',
                'column': 'duration',
                'lower': 120,
                'highlight_color': '#ef4444',
                'highlight_scope': 'cell',
            },
        ],
    )

    assets.push(duration_hist, name='duration_hist', title='Distribution of movie durations (<3h)')
    return


@app.cell
def _(movies_df):
    dates = movies_df['date_published']
    movies_df_cleaned_date = movies_df.loc[
        (dates >= pd.Timestamp('1980-01-01', tz='UTC')) & (dates < pd.Timestamp('2021-01-01', tz='UTC')),
        ['date_published', 'duration'],
    ]
    return (movies_df_cleaned_date,)


@app.cell
def _(movies_df_cleaned_date):
    publication_hist = assets.Collection(display_mode='3_columns')
    publication_hist.add_asset(
        assets.Histogram(
            movies_df_cleaned_date[movies_df_cleaned_date['duration'] < 90],
            x='date_published',
            color='#22c55e',
        ),
        name='short_movies',
        title='Short movies (<90 minutes)',
    )
    publication_hist.add_asset(
        assets.Histogram(
            movies_df_cleaned_date[
                (movies_df_cleaned_date['duration'] >= 90) & (movies_df_cleaned_date['duration'] < 120)
            ],
            x='date_published',
            color='#eab308',
        ),
        name='medium_movies',
        title='Medium movies (90-120 minutes)',
    )
    publication_hist.add_asset(
        assets.Histogram(
            movies_df_cleaned_date[movies_df_cleaned_date['duration'] >= 120],
            x='date_published',
            color='#ef4444',
        ),
        name='long_movies',
        title='Long movies (120+ minutes)',
    )

    assets.push(publication_hist, name='publication_hist', title='Distribution of publication date')
    return


@app.cell
def _(movies_df):
    year_duration_bars = assets.BarChart(
        movies_df[['year', 'duration']],
        category='year',
        category_order='category_asc',
        value='duration',
        aggregation='mean',
    )

    assets.push(year_duration_bars, name='year_duration_bars', title='Average duration by publication year')
    return


@app.cell
def _(movies_df):
    long_movies_df = movies_df.loc[
        movies_df['duration'] > 180, ['year', 'duration', 'title', 'country', 'avg_vote']
    ].copy()

    countries = long_movies_df.pop('country').map(', '.join, na_action='ignore')
    top_countries = countries.value_counts().nlargest(10).index
    long_movies_df['country_tag'] = countries.where(countries.isin(top_countries), 'Other')

    year_duration_scatter = assets.ScatterPlot(
        long_movies_df,
        x='year',
        y='duration',
        label='title',
        color='country_tag',
        size='avg_vote',
        size_scaling=3.0,
        y_axis={'scale': 'log'},
    )

    assets.push(year_duration_scatter, name='year_duration_scatter', title='Duration vs year (movies >3h)')
    return


if __name__ == '__main__':
    from bulletjournal.runtime.standalone import run_notebook_app

    run_notebook_app(app, __file__)
