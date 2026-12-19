import marimo

__generated_with = '0.23.8'
app = marimo.App(width='medium', app_title='Movie recommendations')

with app.setup:
    import marimo as mo

    from bulletjournal.datasets import Dataset
    from bulletjournal.runtime import artifacts, assets


@app.cell
def _():
    mo.md("""
    # Movie recommendations

    Match movies and ratings by IMDb title, then compare audience ratings and
    find top titles by year and genre. A movie can count in more than one genre.

    **Inputs:** The prepared `movies` and `ratings` Datasets, and `minimum_votes`
    for the top-title recommendations. Try changing the vote threshold on the canvas.

    **Outputs:** Audience comparison charts and top-movie visualizations for the dashboard.
    """)
    return


@app.cell
def _():
    movies = artifacts.pull(
        name='movies',
        data_type=Dataset,
        description='Processed movie dataset.',
    )
    return (movies,)


@app.cell
def _():
    ratings = artifacts.pull(
        name='ratings',
        data_type=Dataset,
        description='Movie ratings dataset.',
    )
    return (ratings,)


@app.cell
def _():
    minimum_votes = artifacts.pull(
        name='minimum_votes',
        data_type=int,
        description='Minimum total votes for a movie to qualify for top-title recommendations.',
    )
    return (minimum_votes,)


@app.cell
def _(minimum_votes, movies):
    if minimum_votes < 0:
        raise ValueError('Minimum votes must be nonnegative.')

    ranked_movies = movies.df.loc[
        movies.df['votes'] >= minimum_votes,
        [movies.primary_key, 'year', 'genre', 'director', 'avg_vote', 'votes'],
    ].sort_values(by=['avg_vote', 'votes'], ascending=[False, False])
    best_movie_per_year = ranked_movies.drop_duplicates(subset=['year']).sort_values(by='year', ascending=False)
    return best_movie_per_year, ranked_movies


@app.cell
def _(best_movie_per_year):
    genres = best_movie_per_year[['genre']].explode('genre').dropna()
    best_movie_genres = assets.PieChart(genres, category='genre', label_threshold=3)

    assets.push(
        best_movie_genres,
        name='best_movie_genres',
        title='Genres of top movies by year (all genre tags counted)',
    )
    return


@app.cell
def _(best_movie_per_year):
    directors = best_movie_per_year[['director']].explode('director').dropna()
    best_movie_directors = assets.PieChart(directors, category='director', label_threshold=3)

    assets.push(
        best_movie_directors,
        name='best_movie_directors',
        title='Directors of top movies by year',
    )
    return


@app.cell
def _(movies, ratings):
    movie_key, ratings_key = movies.primary_key, ratings.primary_key
    if (
        movie_key is None
        or ratings_key is None
        or movies.columns[movie_key].annotations.get('metadata', {}).get('domain') != 'imdb:title'
        or ratings.columns[ratings_key].annotations.get('metadata', {}).get('domain') != 'imdb:title'
    ):
        raise ValueError('Movies and ratings must both use an IMDb title primary key.')

    audience_ratings = ratings.df.loc[
        (ratings.df['males_allages_votes'] >= 100) & (ratings.df['females_allages_votes'] >= 100),
        [ratings_key, 'males_allages_avg_vote', 'females_allages_avg_vote'],
    ].dropna()
    audience_comparison = movies.df[[movie_key, 'title', 'duration', 'genre']].merge(
        audience_ratings, left_on=movie_key, right_on=ratings_key, validate='one_to_one'
    )
    audience_comparison['male_rating_difference'] = (
        audience_comparison['males_allages_avg_vote'] - audience_comparison['females_allages_avg_vote']
    )
    return (audience_comparison,)


@app.cell
def _(audience_comparison):
    scatter_data = (
        audience_comparison[['title', 'males_allages_avg_vote', 'females_allages_avg_vote']]
        .assign(male_rating_difference_abs=audience_comparison['male_rating_difference'].abs())
        .nlargest(1000, 'male_rating_difference_abs')
    )
    male_female_scatter = assets.ScatterPlot(
        scatter_data,
        x='males_allages_avg_vote',
        y='females_allages_avg_vote',
        size='male_rating_difference_abs',
        label='title',
        min_point_size=10,
        max_point_size=300,
        shape_style='filled',
        size_scaling=1.5,
        x_axis={'label_size': 20, 'label': 'Average male vote'},
        y_axis={'label_size': 20, 'label': 'Average female vote'},
    )
    assets.push(male_female_scatter, name='male_female_scatter', title='Male/female top 1000 rating difference')
    return


@app.cell
def _(audience_comparison):
    long_movies_by_genre = (
        audience_comparison.loc[audience_comparison['duration'] > 180, ['genre', 'male_rating_difference']]
        .explode('genre')
        .dropna(subset=['genre'])
    )

    gender_difference_by_genre = assets.BarChart(
        long_movies_by_genre,
        category='genre',
        value='male_rating_difference',
        aggregation='average',
        category_order='value_asc',
    )

    assets.push(
        gender_difference_by_genre,
        name='gender_difference_by_genre',
        title='Male/female rating difference by genre (movies >3h)',
    )
    return


@app.cell
def _(movies, ranked_movies):
    imdb_asset_collection = assets.Collection(display_mode='single')

    best_movie_per_genre = (
        ranked_movies[[movies.primary_key, 'genre']]
        .explode('genre')
        .dropna(subset=['genre'])
        .drop_duplicates(subset=['genre'])
        .sort_values('genre')
    )

    for _title_id, _genre in best_movie_per_genre.itertuples(index=False, name=None):
        iframe_asset = assets.Iframe(f'https://hub.toolforge.org/P345:{_title_id}?site=enwiki')
        imdb_asset_collection.add_asset(iframe_asset, title=f'Best {_genre.lower()} movie')

    assets.push(imdb_asset_collection, name='imdb_top_movies', title='Wikipedia page for the top movie per genre')
    return


if __name__ == '__main__':
    from bulletjournal.runtime.standalone import run_notebook_app

    run_notebook_app(app, __file__)
